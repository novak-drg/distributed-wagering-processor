import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { exponentialBackoffMs } from '../../../src/shared/backoff.ts';
import { Money } from '../../../src/shared/money.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  backendPid,
  bound,
  brl,
  command,
  createHarness,
  createObserver,
  eventsOf,
  expectEveryWalletIntact,
  expectWalletIntact,
  ledgerOf,
  newWallet,
  SteppingClock,
  transactionsOf,
  waitForLockWaiters,
  walletState,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('75.00', '90.00', '107.00');

// The order of what one execution writes, and the instants it writes, against the wallet lock.
// Queues on the lock are proven by what PostgreSQL reports (sessions blocked by the holder,
// pg_blocking_pids); nothing sleeps to force an order.

/** Executions queued on one wallet in the instants test. */
const QUEUED = 10;
/** Identical executions in the idempotency test. */
const PARALLEL = 50;
/** Sessions seen blocked by the first lock holder in the idempotency test. */
const WAITERS = 5;
const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 60_000;
const CONTEXT: ApplyContext = { correlationId: 'correlation-ordering' };

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

function resultOf(outcome: ApplyWagerTransactionOutcome | undefined): {
  transaction: WagerTransaction;
  idempotentReplay: boolean;
} {
  if (outcome?.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome?.type}`);
  }
  return outcome;
}

interface Signal {
  promise: Promise<void>;
  resolve: () => void;
}

function signal(): Signal {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** ISO instants that never go back: sorting them changes nothing. */
function expectNonDecreasing(instants: readonly string[]): void {
  expect(instants).toEqual([...instants].sort());
}

/** ISO instants that always move forward: sorted, and no two alike. */
function expectStrictlyIncreasing(instants: readonly string[]): void {
  expectNonDecreasing(instants);
  expect(new Set(instants).size).toBe(instants.length);
}

/**
 * PostgreSQL does not promise a strict FIFO for a row lock, so the order of the grants is not
 * asserted against the order of the queue. The sessions enter the queue from the last arrival
 * down; the grants coming back in plain arrival order would take the opposite of FIFO, so at
 * least one pair is inverted.
 */
function expectGrantsDifferFromArrival(granted: readonly number[]): void {
  expect(granted).not.toEqual(granted.map((_, index) => index));
}

/**
 * Takes the wallet's row lock on a connection of its own and keeps it until `release`. `pid` is
 * that connection's backend, for pg_blocking_pids.
 */
async function holdWalletLock(
  walletId: string,
): Promise<{ pid: number; release(): Promise<void> }> {
  let reportPid: (pid: number) => void = () => {};
  const locked = new Promise<number>((resolve) => {
    reportPid = resolve;
  });
  const release = signal();
  const holding = observer.em.fork().transactional(async (em) => {
    await em.execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE', [walletId]);
    const [row] = await em.execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
    if (row === undefined) {
      throw new Error('pg_backend_pid() returned no row');
    }
    reportPid(row.pid);
    await release.promise;
  });
  const pid = await Promise.race([
    locked,
    holding.then(() => {
      throw new Error('the holder ended before taking the lock');
    }),
  ]);
  return {
    pid,
    release: async () => {
      release.resolve();
      await holding;
    },
  };
}

/**
 * Runs one execution per command on one wallet. All of them arrive, in index order, while another
 * connection holds the wallet lock; then they enter the lock queue from the last arrival down.
 * `granted` lists the indexes in the order lockById returned the lock.
 */
async function runQueuedInReverse(
  walletId: string,
  commands: readonly SubmitWagerTransactionCommand[],
): Promise<{ outcomes: ApplyWagerTransactionOutcome[]; granted: number[] }> {
  const clock = new SteppingClock(T0);
  const granted: number[] = [];
  // Execution i enters the lock queue only on its turn.
  const turns = commands.map(() => signal());
  const harnesses = turns.map((turn, index) => {
    const real = new MikroOrmWalletRepository(db.runner);
    const wallets: WalletRepository = {
      ...bound(real),
      lockById: async (id) => {
        await turn.promise;
        const wallet = await real.lockById(id);
        granted.push(index);
        return wallet;
      },
    };
    return createHarness(db, { clock, wallets });
  });

  const holder = await holdWalletLock(walletId);
  // Arrival: each execution reads its receipt instant before its first await, in index order.
  const running = Promise.allSettled(
    harnesses.map((harness, index) => {
      const queued = commands[index];
      if (queued === undefined) {
        throw new Error(`no command at index ${index}`);
      }
      return harness.useCase.execute(queued, CONTEXT);
    }),
  );
  try {
    for (let queued = 1; queued <= commands.length; queued += 1) {
      turns[commands.length - queued]?.resolve();
      await waitForLockWaiters(observer, queued, holder.pid);
    }
  } finally {
    await holder.release();
  }
  const settled = await running;
  const outcomes = settled.map((result) => {
    if (result.status === 'rejected') {
      throw result.reason;
    }
    return result.value;
  });
  return { outcomes, granted };
}

describe('instants decided under the wallet lock', () => {
  it(
    `follow walletVersion when ${QUEUED} queued bets take the lock out of their arrival order`,
    async () => {
      const wallet = await newWallet(db, '100.00');
      const { outcomes: raw, granted } = await runQueuedInReverse(
        wallet.id,
        Array.from({ length: QUEUED }, () => command(wallet, { money: brl('1.00') })),
      );
      const outcomes = raw.map((outcome) => resultOf(outcome));
      expect(
        outcomes.map((outcome) => [outcome.transaction.status, outcome.idempotentReplay]),
      ).toEqual(Array(QUEUED).fill([WagerTransactionStatus.Processed, false]));
      const arrivalOf = new Map(outcomes.map((outcome, index) => [outcome.transaction.id, index]));

      // Wallet versions 2.. were handed out in the order the lock was granted.
      const entries = await db.sql<{
        wallet_version: number;
        transaction_id: string;
        created_at: string;
      }>(
        `SELECT wallet_version, transaction_id, to_json(created_at) #>> '{}' AS created_at
           FROM wallet_ledger_entries WHERE wallet_id = ? AND wallet_version > 1
          ORDER BY wallet_version`,
        [wallet.id],
      );
      expect(granted).toHaveLength(QUEUED);
      expect(entries.map((entry) => arrivalOf.get(entry.transaction_id))).toEqual(granted);
      expectGrantsDifferFromArrival(granted);
      const stored = new Map((await transactionsOf(db, wallet.id)).map((row) => [row.id, row]));
      // createdAt is the moment of receipt, so it follows arrival whatever the lock order was.
      const receivedInArrival = outcomes.map(
        (outcome) => stored.get(outcome.transaction.id)?.createdAt ?? '',
      );
      expectStrictlyIncreasing(receivedInArrival);

      // What was decided under the lock follows the version order.
      expectStrictlyIncreasing(entries.map((entry) => new Date(entry.created_at).toISOString()));
      expectStrictlyIncreasing(
        entries.map((entry) => stored.get(entry.transaction_id)?.processedAt ?? ''),
      );
      const changes = await db.sql<{
        wallet_version: number;
        occurred_at: string;
        payload_occurred_at: string;
      }>(
        `SELECT (payload -> 'data' ->> 'walletVersion')::integer AS wallet_version,
                to_json(occurred_at) #>> '{}' AS occurred_at,
                payload ->> 'occurredAt' AS payload_occurred_at
           FROM outbox_messages
          WHERE event_type = 'WalletBalanceChanged' AND aggregate_id = ?
          ORDER BY wallet_version`,
        [wallet.id],
      );
      expect(changes.map((change) => change.wallet_version)).toEqual(
        entries.map((entry) => entry.wallet_version),
      );
      const occurred = changes.map((change) => new Date(change.occurred_at).toISOString());
      expectStrictlyIncreasing(occurred);
      expect(changes.map((change) => change.payload_occurred_at)).toEqual(occurred);
      expect(await walletState(db, wallet.id)).toEqual({
        balance: '90.00',
        version: QUEUED + 1,
      });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'follows the lock order for a queue that ends in every kind of decision',
    async () => {
      const wallet = await newWallet(db, '100.00');
      // In arrival order. The sessions enter the lock queue from the last arrival down.
      const queue: {
        label: string;
        command: SubmitWagerTransactionCommand;
        status: WagerTransactionStatus;
        failureCode?: FailureCode;
        movesBalance: boolean;
      }[] = [
        {
          label: 'insufficient funds',
          command: command(wallet, { money: brl('500.00') }),
          status: WagerTransactionStatus.Rejected,
          failureCode: FailureCode.InsufficientFunds,
          movesBalance: false,
        },
        {
          label: 'player mismatch',
          command: command(wallet, { playerId: 'player-of-another-wallet' }),
          status: WagerTransactionStatus.Rejected,
          failureCode: FailureCode.PlayerMismatch,
          movesBalance: false,
        },
        {
          label: 'currency mismatch',
          command: command(wallet, { money: Money.from({ amount: '1.00', currency: 'USD' }) }),
          status: WagerTransactionStatus.Rejected,
          failureCode: FailureCode.CurrencyMismatch,
          movesBalance: false,
        },
        {
          label: 'loss',
          command: command(wallet, { kind: WagerTransactionKind.Loss, money: brl('1.00') }),
          status: WagerTransactionStatus.Processed,
          movesBalance: false,
        },
        {
          label: 'win',
          command: command(wallet, { kind: WagerTransactionKind.Win, money: brl('10.00') }),
          status: WagerTransactionStatus.Processed,
          movesBalance: true,
        },
        {
          label: 'refund of a reference that never arrived',
          command: command(wallet, {
            kind: WagerTransactionKind.Refund,
            money: brl('1.00'),
            referenceExternalTransactionId: 'ext-never-sent',
          }),
          status: WagerTransactionStatus.PendingReference,
          movesBalance: false,
        },
        {
          label: 'bet',
          command: command(wallet, { money: brl('1.00') }),
          status: WagerTransactionStatus.Processed,
          movesBalance: true,
        },
        {
          label: 'last bet',
          command: command(wallet, { money: brl('2.00') }),
          status: WagerTransactionStatus.Processed,
          movesBalance: true,
        },
      ];
      const count = queue.length;

      const { outcomes: raw, granted } = await runQueuedInReverse(
        wallet.id,
        queue.map((item) => item.command),
      );
      const results = raw.map((outcome) => resultOf(outcome));

      // Every execution was granted the lock once, out of arrival order, and every kind of
      // decision was reached.
      expect([...granted].sort((a, b) => a - b)).toEqual(
        Array.from({ length: count }, (_, i) => i),
      );
      expectGrantsDifferFromArrival(granted);
      expect(results.map((result) => result.idempotentReplay)).toEqual(Array(count).fill(false));
      const stored = new Map((await transactionsOf(db, wallet.id)).map((row) => [row.id, row]));
      const rows = results.map((result) => {
        const row = stored.get(result.transaction.id);
        if (row === undefined) {
          throw new Error('a decided transaction was not stored');
        }
        return row;
      });
      expect(rows.map((row) => [row.status, row.failureCode])).toEqual(
        queue.map((item) => [item.status, item.failureCode ?? null]),
      );

      // Receipt is in arrival order and before any lock.
      const received = rows.map((row) => row.createdAt);
      expectStrictlyIncreasing(received);

      // The instant of each decision: processedAt, or for the one still waiting, the instant it
      // started waiting (its retry is due one backoff step later).
      const decidedAt = rows.map((row) => {
        if (row.status !== WagerTransactionStatus.PendingReference) {
          return row.processedAt ?? '';
        }
        expect(row.processedAt).toBeNull();
        return new Date(
          new Date(row.nextAttemptAt ?? '').getTime() - exponentialBackoffMs(1),
        ).toISOString();
      });
      expect(decidedAt).not.toContain('');
      expect(decidedAt.every((instant) => instant > (received.at(-1) ?? ''))).toBe(true);
      const inLockOrder = granted.map((index) => decidedAt[index] ?? '');
      expectStrictlyIncreasing(inLockOrder);

      // The ledger and the events carry the same instant as the decision, in grant order.
      const movers = granted.filter((index) => queue[index]?.movesBalance);
      const entries = await db.sql<{
        wallet_version: number;
        transaction_id: string;
        created_at: string;
      }>(
        `SELECT wallet_version, transaction_id, to_json(created_at) #>> '{}' AS created_at
           FROM wallet_ledger_entries WHERE wallet_id = ? AND wallet_version > 1
          ORDER BY wallet_version`,
        [wallet.id],
      );
      expect(entries.map((entry) => entry.transaction_id)).toEqual(
        movers.map((index) => results[index]?.transaction.id ?? ''),
      );
      expect(entries.map((entry) => new Date(entry.created_at).toISOString())).toEqual(
        movers.map((index) => decidedAt[index] ?? ''),
      );
      for (const [index, result] of results.entries()) {
        const events = await eventsOf(db, result.transaction.id);
        expect(events.length).toBeGreaterThan(0);
        expect(new Set(events.map((event) => event.occurredAt))).toEqual(
          new Set([decidedAt[index] ?? '']),
        );
        expect(new Set(events.map((event) => event.payload.occurredAt))).toEqual(
          new Set([decidedAt[index] ?? '']),
        );
      }
      expect(await walletState(db, wallet.id)).toEqual({ balance: '107.00', version: 4 });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('event order within one transaction', () => {
  /** The real outbox, recording the event types of every insertAll, in the order given. */
  function recordingOutbox(): { outbox: OutboxRepository; inserted: string[][] } {
    const real = new MikroOrmOutboxRepository(db.runner);
    const inserted: string[][] = [];
    return {
      inserted,
      outbox: {
        ...bound(real),
        insertAll: async (messages: readonly OutboxMessage[]) => {
          inserted.push(messages.map((message) => message.eventType));
          await real.insertAll(messages);
        },
      },
    };
  }

  it.each([
    ['a debit (BET)', WagerTransactionKind.Bet],
    ['a credit (WIN)', WagerTransactionKind.Win],
  ])(
    'writes WagerTransactionProcessed before WalletBalanceChanged for %s',
    async (_label, kind) => {
      const wallet = await newWallet(db, '100.00');
      const { outbox, inserted } = recordingOutbox();
      const harness = createHarness(db, { clock: new SteppingClock(T0), outbox });

      const tx = resultOf(
        await harness.useCase.execute(command(wallet, { kind }), CONTEXT),
      ).transaction;

      // In the order the publisher claims them: occurredAt, then id. Both share the instant, so the
      // id (UUIDv7, increasing in the order generated) decides.
      const claimed = await db.runner.run(() =>
        harness.real.outbox.claimDue(new Date('2100-01-01T00:00:00.000Z'), 1000),
      );
      const mine = claimed.filter(
        (message) =>
          (message.payload.data as { transactionId?: unknown } | undefined)?.transactionId ===
          tx.id,
      );
      expect(mine.map((message) => message.eventType)).toEqual([
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      expect(new Set(mine.map((message) => message.occurredAt.toISOString())).size).toBe(1);
      expect((mine[0]?.id ?? '') < (mine[1]?.id ?? '')).toBe(true);
      // And in the order the use case hands them to the outbox.
      expect(inserted).toEqual([['WagerTransactionProcessed', 'WalletBalanceChanged']]);
      expect((await ledgerOf(db, wallet.id)).at(-1)?.transactionId).toBe(tx.id);
    },
  );
});

describe('the idempotency read happens under the wallet lock', () => {
  /**
   * The real wallet repository, except that the first execution to lock keeps the lock until
   * PostgreSQL reports `waiters` sessions blocked behind it.
   */
  function firstLockHeld(waiters: number): { wallets: WalletRepository; waitersSeen: number[] } {
    const real = new MikroOrmWalletRepository(db.runner);
    const waitersSeen: number[] = [];
    let held = false;
    return {
      waitersSeen,
      wallets: {
        ...bound(real),
        lockById: async (id) => {
          const wallet = await real.lockById(id);
          if (!held) {
            held = true;
            waitersSeen.push(await waitForLockWaiters(observer, waiters, await backendPid(db)));
          }
          return wallet;
        },
      },
    };
  }

  /** The real transaction repository, counting the calls of insert and keeping their failures. */
  function countingInserts(): {
    transactions: WagerTransactionRepository;
    calls: () => number;
    failures: unknown[];
  } {
    const real = new MikroOrmWagerTransactionRepository(db.runner);
    const failures: unknown[] = [];
    let calls = 0;
    return {
      calls: () => calls,
      failures,
      transactions: {
        ...bound(real),
        insert: async (transaction) => {
          calls += 1;
          try {
            await real.insert(transaction);
          } catch (error) {
            failures.push(error);
            throw error;
          }
        },
      },
    };
  }

  it(
    `inserts once for ${PARALLEL} identical executions of the same bet`,
    async () => {
      const wallet = await newWallet(db, '100.00');
      const probe = firstLockHeld(WAITERS);
      const counter = countingInserts();
      const harness = createHarness(db, {
        wallets: probe.wallets,
        transactions: counter.transactions,
        // The lock holder and WAITERS sessions blocked behind it: that many runs of one wallet at once.
        walletSlots: WAITERS + 1,
      });
      const bet = command(wallet);

      const outcomes = await Promise.all(
        Array.from({ length: PARALLEL }, () => harness.useCase.execute(bet, CONTEXT)),
      );

      expect(probe.waitersSeen[0]).toBeGreaterThanOrEqual(WAITERS);
      // Read after the lock, every copy behind the first one finds it committed.
      expect(counter.calls()).toBe(1);
      expect(counter.failures).toEqual([]);
      const results = outcomes.map((outcome) => resultOf(outcome));
      expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
      expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '75.00', version: 2 });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(0);
  });
});
