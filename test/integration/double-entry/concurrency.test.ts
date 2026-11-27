import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { arrive, at, createWorker, signal } from '../pending-references/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import {
  backendPid,
  bound,
  brl,
  CONSUMER,
  command,
  createHarness,
  createObserver,
  expectWalletIntact,
  FixedClock,
  type Harness,
  interleave,
  newWallet,
  type WalletRef,
  waitForLockWaiters,
  walletState,
} from '../wagering-application/support.ts';
import { walletApplication } from '../wallet-application/support.ts';
import {
  bookTotalsByCurrency,
  compactBookOf,
  locksAndWrites,
  rowsOfTransaction,
  type StatementRecorder,
  statementRecorder,
  unbalancedTransactions,
} from './support.ts';

// The counterpart is written inside the wallet's lock and adds no row that two wallets share:
// transactions on different wallets never wait for each other, the ones on one wallet queue as
// before, and every write path sends its statements in the order the schema demands, so the lock
// order is unchanged and no new deadlock can form: PostgreSQL counts none. Nothing sleeps to force
// an order: overlap is proven by what PostgreSQL reports.

const CONTEXT: ApplyContext = { correlationId: 'correlation-double-entry' };
const TIMEOUT_MS = 60_000;
/** One per pooled connection of the runner: every one of them holds a transaction at once. */
const HELD_AT_ONCE = 20;

/**
 * The concurrent movements run on a pool of their own, tagged with this application name. A
 * backend flushes its statistics when it exits, so once this pool is closed and its sessions are
 * gone, the deadlock count of the database is final.
 */
const MOVERS = 'double-entry-concurrency';

let db: TestDatabase;
let observer: MikroORM;
let recorder: StatementRecorder;
let moversOrm: MikroORM | undefined;
/** The test database, reached through the movers' pool. */
let movers: TestDatabase;
let deadlocksBefore: number;

/** Deadlocks PostgreSQL has counted in the test database. */
async function deadlocks(): Promise<number> {
  const [row] = await observer.em.fork().execute<{ deadlocks: number }[]>(
    `SELECT COALESCE(SUM(deadlocks), 0)::integer AS deadlocks
       FROM pg_stat_database WHERE datname = current_database()`,
  );
  return row?.deadlocks ?? -1;
}

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
  recorder = await statementRecorder(db);
  const options = buildMikroOrmOptions(db.config);
  moversOrm = await MikroORM.init({
    ...options,
    contextName: MOVERS,
    driverOptions: { ...options.driverOptions, application_name: MOVERS },
  });
  movers = { ...db, orm: moversOrm, runner: new MikroOrmTransactionRunner(moversOrm) };
  deadlocksBefore = await deadlocks();
});

afterAll(async () => {
  await moversOrm?.close(true);
  await recorder?.close();
  await observer?.close(true);
  await db?.drop();
});

function executeAll(
  harness: Harness,
  commands: readonly SubmitWagerTransactionCommand[],
): Promise<PromiseSettledResult<ApplyWagerTransactionOutcome>[]> {
  return Promise.allSettled(commands.map((cmd) => harness.useCase.execute(cmd, CONTEXT)));
}

/** The transactions of every execution, after checking that none failed (a deadlock would). */
function transactionsOf(
  settled: readonly PromiseSettledResult<ApplyWagerTransactionOutcome>[],
): WagerTransaction[] {
  const failures = settled
    .filter((result) => result.status === 'rejected')
    .map((result) => {
      const reason = result.reason as { name?: unknown; reason?: unknown; code?: unknown };
      return `${String(reason.name)} ${String(reason.reason ?? reason.code)}`;
    });
  expect(failures).toEqual([]);
  return settled.map((result) => {
    if (result.status !== 'fulfilled' || result.value.type !== 'RESULT') {
      throw new Error('expected a RESULT');
    }
    return result.value.transaction;
  });
}

async function committedStakes(): Promise<number> {
  const [row] = await observer.em.fork().execute<{ count: number }[]>(
    `SELECT count(*)::integer AS count FROM system_ledger_entries
        WHERE account = 'STAKES' AND currency = 'BRL'`,
  );
  return row?.count ?? -1;
}

describe('transactions on different wallets', () => {
  it(
    `${HELD_AT_ONCE} hold their STAKES counterpart in BRL at the same time, none waits for another, and all commit`,
    async () => {
      const owners: WalletRef[] = [];
      for (let index = 0; index < HELD_AT_ONCE; index += 1) {
        owners.push(await newWallet(db, '100.00'));
      }
      const real = new MikroOrmWalletRepository(movers.runner);
      const holders: number[] = [];
      const allHolding = signal();
      const release = signal();
      const wallets: WalletRepository = {
        ...bound(real),
        applyMovement: async (wallet, entry, counterpart) => {
          await real.applyMovement(wallet, entry, counterpart);
          holders.push(await backendPid(movers));
          if (holders.length === HELD_AT_ONCE) {
            allHolding.resolve();
          }
          await release.promise;
        },
      };
      const harness = createHarness(movers, { wallets });
      const stakesBefore = await committedStakes();

      const running = executeAll(
        harness,
        owners.map((owner) => command(owner, { money: brl('10.00') })),
      );
      let sessions: unknown;
      let waitingLocks: unknown;
      let stakesWhileHeld = -1;
      try {
        await Promise.race([
          allHolding.promise,
          running.then(() => {
            throw new Error('finished before every counterpart was held');
          }),
        ]);
        const probe = observer.em.fork();
        // Backend pids come from PostgreSQL itself, so they are safe to inline.
        sessions = await probe.execute(
          `SELECT state, cardinality(pg_blocking_pids(pid))::integer AS blockers
             FROM pg_stat_activity WHERE pid IN (${holders.join(', ')})`,
        );
        waitingLocks = await probe.execute(
          `SELECT count(*)::integer AS count FROM pg_locks l
             JOIN pg_stat_activity a ON a.pid = l.pid
            WHERE a.datname = current_database() AND NOT l.granted`,
        );
        stakesWhileHeld = await committedStakes();
      } finally {
        release.resolve();
      }
      const transactions = transactionsOf(await running);

      expect(new Set(holders).size).toBe(HELD_AT_ONCE);
      expect(sessions).toEqual(
        Array(HELD_AT_ONCE).fill({ state: 'idle in transaction', blockers: 0 }),
      );
      expect(waitingLocks).toEqual([{ count: 0 }]);
      // Written and held by twenty open transactions, not yet visible to anyone else.
      expect(stakesWhileHeld).toBe(stakesBefore);
      expect(transactions.map((tx) => tx.status)).toEqual(
        Array(HELD_AT_ONCE).fill(WagerTransactionStatus.Processed),
      );
      expect(await committedStakes()).toBe(stakesBefore + HELD_AT_ONCE);
      for (const owner of owners) {
        await expectWalletIntact(db, owner.id);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'apply movements and reversals of every kind on ten wallets at once without a deadlock, every transaction balanced',
    async () => {
      const harness = createHarness(movers);
      const { Bet, Win, Loss, Refund, Rollback } = WagerTransactionKind;
      const perWallet: SubmitWagerTransactionCommand[][] = [];
      const owners: WalletRef[] = [];
      for (let index = 0; index < 10; index += 1) {
        const owner = await newWallet(db, '1000.00');
        owners.push(owner);
        const placed = async (kind: WagerTransactionKind, amount: string, reference?: string) =>
          arrive(
            harness,
            command(owner, { kind, money: brl(amount), referenceExternalTransactionId: reference }),
          );
        const toRefund = await placed(Bet, '50.00');
        const toCancel = await placed(Bet, '40.00');
        const winToCancel = await placed(Win, '30.00');
        const refundedBet = await placed(Bet, '20.00');
        const refundToCancel = await placed(Refund, '20.00', refundedBet.externalTransactionId);
        const reversing = (
          kind: WagerTransactionKind,
          amount: string,
          reference: WagerTransaction,
        ) =>
          command(owner, {
            kind,
            money: brl(amount),
            referenceExternalTransactionId: reference.externalTransactionId,
          });
        perWallet.push([
          command(owner, { money: brl('10.00') }),
          command(owner, { kind: Win, money: brl('15.00') }),
          command(owner, { kind: Loss, money: brl('5.00') }),
          reversing(Refund, '50.00', toRefund),
          reversing(Rollback, '40.00', toCancel),
          reversing(Rollback, '30.00', winToCancel),
          reversing(Rollback, '20.00', refundToCancel),
        ]);
      }

      const transactions = transactionsOf(await executeAll(harness, interleave(perWallet)));

      expect(new Set(transactions.map((tx) => tx.status))).toEqual(
        new Set([WagerTransactionStatus.Processed]),
      );
      for (const owner of owners) {
        expect(await walletState(db, owner.id)).toEqual({ balance: '985.00', version: 12 });
        await expectWalletIntact(db, owner.id);
      }
      expect(await unbalancedTransactions(db)).toEqual([]);
      expect(await bookTotalsByCurrency(db)).toEqual({ BRL: '0.00' });
    },
    TIMEOUT_MS,
  );
});

describe('transactions on one wallet', () => {
  it(
    'fifty bets in parallel write one counterpart per processed bet and none for the rejected ones',
    async () => {
      const wallet = await newWallet(db, '100.00');
      const harness = createHarness(movers);

      const transactions = transactionsOf(
        await executeAll(
          harness,
          Array.from({ length: 50 }, () => command(wallet, { money: brl('5.00') })),
        ),
      );

      const processed = transactions.filter((tx) => tx.status === WagerTransactionStatus.Processed);
      const rejected = transactions.filter((tx) => tx.status === WagerTransactionStatus.Rejected);
      expect([processed.length, rejected.length]).toEqual([20, 30]);
      for (const tx of processed) {
        expect(await rowsOfTransaction(db, tx.id)).toEqual({ entries: 1, counterparts: 1 });
      }
      for (const tx of rejected) {
        expect(await rowsOfTransaction(db, tx.id)).toEqual({ entries: 0, counterparts: 0 });
      }
      expect(await compactBookOf(db, wallet.id)).toEqual([
        ['OPENING', null, 'CREDIT', '100.00', 'FUNDING', 'DEBIT'],
        ...Array(20).fill(['BET', null, 'DEBIT', '5.00', 'STAKES', 'CREDIT']),
      ]);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '0.00', version: 21 });
      await expectWalletIntact(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'two bets of 80.00 against 100.00 at the same time write one debit and one counterpart',
    async () => {
      for (let round = 0; round < 5; round += 1) {
        const wallet = await newWallet(db, '100.00');
        const real = new MikroOrmWalletRepository(movers.runner);
        let held = false;
        let waiters = 0;
        const wallets: WalletRepository = {
          ...bound(real),
          lockById: async (id) => {
            const locked = await real.lockById(id);
            if (!held) {
              held = true;
              waiters = await waitForLockWaiters(observer, 1, await backendPid(movers));
            }
            return locked;
          },
        };
        const harness = createHarness(movers, { wallets });

        const transactions = transactionsOf(
          await executeAll(harness, [
            command(wallet, { money: brl('80.00') }),
            command(wallet, { money: brl('80.00') }),
          ]),
        );

        expect(waiters).toBeGreaterThanOrEqual(1);
        expect(transactions.map((tx) => tx.status).sort()).toEqual([
          WagerTransactionStatus.Processed,
          WagerTransactionStatus.Rejected,
        ]);
        expect(await compactBookOf(db, wallet.id)).toEqual([
          ['OPENING', null, 'CREDIT', '100.00', 'FUNDING', 'DEBIT'],
          ['BET', null, 'DEBIT', '80.00', 'STAKES', 'CREDIT'],
        ]);
        await expectWalletIntact(db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe('deadlocks', () => {
  it('PostgreSQL counted none in the database during every concurrent movement above', async () => {
    await moversOrm?.close(true);
    moversOrm = undefined;
    await pollUntil(
      'the sessions of the closed pool to end',
      async () => {
        const [row] = await observer.em.fork().execute<{ count: number }[]>(
          `SELECT count(*)::integer AS count FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = ?`,
          [MOVERS],
        );
        return row?.count === 0 ? true : undefined;
      },
      { timeoutMs: 10_000, intervalMs: 50 },
    );

    expect(await deadlocks()).toBe(deadlocksBefore);
  });
});

describe('the statements of each write path, in order', () => {
  function recorded(): TestDatabase {
    return { ...db, runner: recorder.runner };
  }

  /** The only transaction recorded since the last clear, checked to start and commit. */
  function onlyTransaction(): string[] {
    const transactions = recorder.transactions();
    expect(transactions).toHaveLength(1);
    const [transaction = []] = transactions;
    expect([transaction[0], transaction[1], transaction.at(-1)]).toEqual([
      'begin',
      'timeouts',
      'commit',
    ]);
    return transaction;
  }

  it('applying from the API: the wallet lock, then the transaction, the balance, the entry, its counterpart and the events', async () => {
    const wallet = await newWallet(db, '100.00');
    const harness = createHarness(recorded());
    recorder.clear();

    await arrive(harness, command(wallet));

    expect(locksAndWrites(onlyTransaction())).toEqual([
      'lock wallets',
      'insert wager_transactions',
      'update wallets',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries',
      'insert outbox_messages',
    ]);
  });

  it('applying from the queue: the inbox row first, then the same order, then the inbox marked', async () => {
    const wallet = await newWallet(db, '100.00');
    const harness = createHarness(recorded());
    recorder.clear();

    const outcome = await harness.useCase.execute(command(wallet), {
      correlationId: 'correlation-queue',
      inbox: { consumerName: CONSUMER, messageId: `message-${newId()}` },
    });

    expect(outcome.type).toBe('RESULT');
    expect(locksAndWrites(onlyTransaction())).toEqual([
      'insert inbox_messages',
      'lock wallets',
      'insert wager_transactions',
      'update wallets',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries',
      'insert outbox_messages',
      'update inbox_messages',
    ]);
  });

  it('resolving a waiting transaction: the wallet lock, then its update, the balance, the entry, its counterpart and the events', async () => {
    const start = new Date();
    const clock = new FixedClock(start);
    const arrivals = createHarness(db, { clock });
    const wallet = await newWallet(db, '100.00');
    const reference = `ext-${newId()}`;
    await arrive(
      arrivals,
      command(wallet, {
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: reference,
      }),
    );
    await arrive(arrivals, command(wallet, { externalTransactionId: reference }));
    const { worker } = createWorker(db, { clock, runner: recorder.runner });
    clock.set(at(start, 1_000));
    recorder.clear();

    await worker.runOnce();

    const [due, settle] = recorder.transactions();
    expect(locksAndWrites(due ?? [])).toEqual([]);
    expect(settle?.at(-1)).toBe('commit');
    expect(locksAndWrites(settle ?? [])).toEqual([
      'lock wallets',
      'update wager_transactions',
      'update wallets',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries',
      'insert outbox_messages',
    ]);
  });

  it('opening a wallet: the wallet, its OPENING, the entry, its counterpart and the events', async () => {
    const app = walletApplication(recorded());
    recorder.clear();

    const outcome = await app.open.execute(
      { playerId: `player-${newId()}`, initialBalance: brl('100.00') },
      { correlationId: 'correlation-open' },
    );

    expect(outcome.type).toBe('OPENED');
    expect(locksAndWrites(onlyTransaction())).toEqual([
      'insert wallets',
      'insert wager_transactions',
      'insert wallet_ledger_entries',
      'insert system_ledger_entries',
      'insert outbox_messages',
    ]);
  });
});
