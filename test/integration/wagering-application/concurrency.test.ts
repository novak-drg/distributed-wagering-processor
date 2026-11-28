import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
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
  type Harness,
  interleave,
  ledgerOf,
  newWallet,
  tablesSnapshot,
  transactionsOf,
  type WalletRef,
  waitForLockWaiters,
  walletState,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('20.00', '75.00');

// Section 13, concurrency items 1, 2 and 3, through the use case. Every execution is its own
// runner transaction on its own pooled connection, all started at once. Where the overlap matters
// it is proven by what PostgreSQL reports (sessions blocked by the lock holder) or by a gate that
// only opens once every wallet is locked; nothing sleeps to force an order.

/** Section 8, run on new wallets one after the other, each with proven overlap. */
const SECTION_8_ROUNDS = 20;
/** Section 8 on this many wallets in one burst (two executions each). */
const SECTION_8_BURST = 20;
/** Section 13, concurrency item 1. */
const PARALLEL = 50;
const SAME_BET_ROUNDS = 5;
/** The same bet 50 times on this many wallets in one burst. */
const SAME_BET_BURST = 10;
/** Sessions seen blocked by the first lock holder in the 50-execution rounds. */
const WAITERS = 5;
/** Wallets that hold their lock at the same time. */
const DISTINCT_WALLETS = 10;
const LOCK_NOT_AVAILABLE = '55P03';
const TIMEOUT_MS = 120_000;
const CONTEXT: ApplyContext = { correlationId: 'correlation-concurrency' };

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

interface LockProbe {
  wallets: WalletRepository;
  /** Backend pids of the transactions that took a wallet lock. */
  pids: Set<number>;
  /** Sessions seen blocked by the first holder, once per wallet when holding. */
  waitersSeen: number[];
}

/**
 * The wallet repository, recording the connection of every lock. With `waiters`, the first
 * execution to lock each wallet keeps the lock until PostgreSQL reports that many sessions blocked
 * by it, so the executions provably overlap on the lock.
 */
function lockProbe(waiters?: number): LockProbe {
  const real = new MikroOrmWalletRepository(db.runner);
  const pids = new Set<number>();
  const held = new Set<string>();
  const waitersSeen: number[] = [];
  return {
    pids,
    waitersSeen,
    wallets: {
      ...bound(real),
      lockById: async (id) => {
        const wallet = await real.lockById(id);
        const pid = await backendPid(db);
        pids.add(pid);
        if (waiters !== undefined && !held.has(id)) {
          held.add(id);
          waitersSeen.push(await waitForLockWaiters(observer, waiters, pid));
        }
        return wallet;
      },
    },
  };
}

function executeAll(
  harness: Harness,
  commands: readonly SubmitWagerTransactionCommand[],
): Promise<ApplyWagerTransactionOutcome[]> {
  return Promise.all(commands.map((cmd) => harness.useCase.execute(cmd, CONTEXT)));
}

function resultOf(outcome: ApplyWagerTransactionOutcome | undefined): {
  transaction: WagerTransaction;
  idempotentReplay: boolean;
} {
  if (outcome?.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome?.type}`);
  }
  return outcome;
}

function summary(outcome: ApplyWagerTransactionOutcome | undefined): unknown {
  const { transaction, idempotentReplay } = resultOf(outcome);
  return {
    id: transaction.id,
    status: transaction.status,
    failureCode: transaction.failureCode,
    balance: transaction.observedBalance?.toJSON().amount,
    idempotentReplay,
  };
}

async function eventCounts(transactionIds: readonly string[]): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const id of transactionIds) {
    for (const event of await eventsOf(db, id)) {
      counts[event.eventType] = (counts[event.eventType] ?? 0) + 1;
    }
  }
  return counts;
}

// ---- section 8 -----------------------------------------------------------------------------

function twoBets(wallet: WalletRef): SubmitWagerTransactionCommand[] {
  return [command(wallet, { money: brl('80.00') }), command(wallet, { money: brl('80.00') })];
}

/** Exactly one PROCESSED, one REJECTED for funds, 20.00 left, one debit, one event set each. */
async function expectSection8(
  wallet: WalletRef,
  outcomes: readonly ApplyWagerTransactionOutcome[],
): Promise<void> {
  const results = outcomes.map((outcome) => resultOf(outcome));
  expect(results.map((result) => result.idempotentReplay)).toEqual([false, false]);
  const byStatus = results
    .map(({ transaction }) => [
      transaction.status,
      transaction.failureCode ?? null,
      transaction.observedBalance?.toJSON().amount,
    ])
    .sort();
  expect(byStatus).toEqual([
    [WagerTransactionStatus.Processed, null, '20.00'],
    [WagerTransactionStatus.Rejected, FailureCode.InsufficientFunds, '20.00'],
  ]);
  const stored = await transactionsOf(db, wallet.id);
  expect(stored.map((row) => [row.status, row.failureCode, row.observedBalance]).sort()).toEqual([
    ['PROCESSED', null, '20.00'],
    ['REJECTED', 'INSUFFICIENT_FUNDS', '20.00'],
  ]);
  const entries = await ledgerOf(db, wallet.id);
  expect(entries.filter((entry) => entry.direction === 'DEBIT')).toHaveLength(1);
  expect(entries).toHaveLength(2);
  expect(await walletState(db, wallet.id)).toEqual({ balance: '20.00', version: 2 });
  expect(await eventCounts(stored.map((row) => row.id))).toEqual({
    WagerTransactionProcessed: 1,
    WalletBalanceChanged: 1,
    WagerTransactionRejected: 1,
  });
  await expectWalletIntact(db, wallet.id);
}

describe('section 8: two bets of 80.00 against 100.00 at the same time', () => {
  it(
    `processes exactly one and rejects the other, on each of ${SECTION_8_ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < SECTION_8_ROUNDS; round += 1) {
        const probe = lockProbe(1);
        const harness = createHarness(db, { wallets: probe.wallets });
        const wallet = await newWallet(db, '100.00');
        const bets = twoBets(wallet);

        const outcomes = await executeAll(harness, bets);

        expect(probe.pids.size).toBe(2);
        expect(probe.waitersSeen[0]).toBeGreaterThanOrEqual(1);
        await expectSection8(wallet, outcomes);

        // Retrying both, in parallel again, replays what is stored and debits nothing.
        const before = await tablesSnapshot(db);
        const replays = await executeAll(harness, bets);
        expect(replays.map(summary)).toEqual(
          outcomes.map((outcome) => ({ ...(summary(outcome) as object), idempotentReplay: true })),
        );
        expect(await tablesSnapshot(db)).toEqual(before);
      }
    },
    TIMEOUT_MS,
  );

  it(
    `holds on ${SECTION_8_BURST} wallets raced in one burst`,
    async () => {
      const probe = lockProbe();
      const harness = createHarness(db, { wallets: probe.wallets });
      const wallets: WalletRef[] = [];
      for (let index = 0; index < SECTION_8_BURST; index += 1) {
        wallets.push(await newWallet(db, '100.00'));
      }
      const perWallet = wallets.map(twoBets);

      const outcomes = await executeAll(harness, interleave(perWallet));

      expect(probe.pids.size).toBeGreaterThan(1);
      for (const [index, wallet] of wallets.entries()) {
        const ids = new Set((perWallet[index] ?? []).map((cmd) => cmd.externalTransactionId));
        const mine = outcomes.filter(
          (outcome) =>
            outcome.type === 'RESULT' && ids.has(outcome.transaction.externalTransactionId),
        );
        await expectSection8(wallet, mine);
      }
      const counters = harness.metrics.snapshot().counters;
      expect(
        counters[seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })],
      ).toBe(SECTION_8_BURST);
      expect(
        counters[seriesKey('wager_transactions_total', { status: 'REJECTED', replay: 'false' })],
      ).toBe(SECTION_8_BURST);
    },
    TIMEOUT_MS,
  );
});

// ---- the same bet 50 times -----------------------------------------------------------------

/** One debit, 49 replays of it with the same id and the same observed balance. */
async function expectSingleDebit(
  wallet: WalletRef,
  outcomes: readonly ApplyWagerTransactionOutcome[],
): Promise<void> {
  expect(outcomes).toHaveLength(PARALLEL);
  const results = outcomes.map((outcome) => resultOf(outcome));
  expect(results.filter((result) => !result.idempotentReplay)).toHaveLength(1);
  expect(new Set(results.map((result) => result.transaction.id)).size).toBe(1);
  expect(
    new Set(results.map((result) => result.transaction.observedBalance?.toJSON().amount)),
  ).toEqual(new Set(['75.00']));
  expect(new Set(results.map((result) => result.transaction.status))).toEqual(
    new Set([WagerTransactionStatus.Processed]),
  );
  const stored = await transactionsOf(db, wallet.id);
  expect(stored.map((row) => row.id)).toEqual([resultOf(outcomes[0]).transaction.id]);
  const debits = (await ledgerOf(db, wallet.id)).filter((entry) => entry.direction === 'DEBIT');
  expect(debits).toHaveLength(1);
  expect(await walletState(db, wallet.id)).toEqual({ balance: '75.00', version: 2 });
  expect(await eventCounts(stored.map((row) => row.id))).toEqual({
    WagerTransactionProcessed: 1,
    WalletBalanceChanged: 1,
  });
  await expectWalletIntact(db, wallet.id);
}

describe('section 13, item 1: the same bet 50 times in parallel', () => {
  it(
    `debits once and replays 49 times, on each of ${SAME_BET_ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < SAME_BET_ROUNDS; round += 1) {
        const probe = lockProbe(WAITERS);
        // The lock holder and WAITERS sessions blocked behind it: that many runs of one wallet at once.
        const harness = createHarness(db, { wallets: probe.wallets, walletSlots: WAITERS + 1 });
        const wallet = await newWallet(db, '100.00');
        const bet = command(wallet);

        const outcomes = await executeAll(harness, Array(PARALLEL).fill(bet));

        expect(probe.pids.size).toBeGreaterThan(WAITERS);
        expect(probe.waitersSeen[0]).toBeGreaterThanOrEqual(WAITERS);
        await expectSingleDebit(wallet, outcomes);
        const counters = harness.metrics.snapshot().counters;
        expect(
          counters[seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'false' })],
        ).toBe(1);
        expect(
          counters[seriesKey('wager_transactions_total', { status: 'PROCESSED', replay: 'true' })],
        ).toBe(PARALLEL - 1);
      }
    },
    TIMEOUT_MS,
  );

  it(
    `debits once per wallet with ${SAME_BET_BURST} wallets in one burst of ${SAME_BET_BURST * PARALLEL}`,
    async () => {
      const probe = lockProbe();
      const harness = createHarness(db, { wallets: probe.wallets });
      const wallets: WalletRef[] = [];
      for (let index = 0; index < SAME_BET_BURST; index += 1) {
        wallets.push(await newWallet(db, '100.00'));
      }
      const perWallet = wallets.map((wallet) => Array(PARALLEL).fill(command(wallet)));

      const outcomes = await executeAll(harness, interleave(perWallet));

      expect(probe.pids.size).toBeGreaterThan(1);
      for (const wallet of wallets) {
        await expectSingleDebit(
          wallet,
          outcomes.filter(
            (outcome) => outcome.type === 'RESULT' && outcome.transaction.walletId === wallet.id,
          ),
        );
      }
    },
    TIMEOUT_MS,
  );
});

// ---- distinct wallets ----------------------------------------------------------------------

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

async function nowaitLockState(walletId: string): Promise<string> {
  try {
    await observer.em
      .fork()
      .execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}

describe('section 13, item 3: distinct wallets in parallel', () => {
  it(
    `${DISTINCT_WALLETS} wallets hold their locks at the same time and all apply`,
    async () => {
      const real = new MikroOrmWalletRepository(db.runner);
      const allLocked = signal();
      const release = signal();
      let locked = 0;
      const wallets: WalletRepository = {
        ...bound(real),
        lockById: async (id) => {
          const wallet = await real.lockById(id);
          locked += 1;
          if (locked === DISTINCT_WALLETS) {
            allLocked.resolve();
          }
          await release.promise;
          return wallet;
        },
      };
      const harness = createHarness(db, { wallets });
      const owners: WalletRef[] = [];
      for (let index = 0; index < DISTINCT_WALLETS; index += 1) {
        owners.push(await newWallet(db, '100.00'));
      }

      const running = executeAll(
        harness,
        owners.map((owner) => command(owner)),
      );
      await Promise.race([
        allLocked.promise,
        running.then(() => {
          throw new Error('finished before every wallet was locked');
        }),
      ]);
      const states = await Promise.all(owners.map((owner) => nowaitLockState(owner.id)));
      release.resolve();
      const outcomes = await running;

      expect(states).toEqual(Array(DISTINCT_WALLETS).fill(LOCK_NOT_AVAILABLE));
      expect(outcomes.map((outcome) => summary(outcome))).toEqual(
        outcomes.map((outcome) => ({
          id: resultOf(outcome).transaction.id,
          status: WagerTransactionStatus.Processed,
          failureCode: undefined,
          balance: '75.00',
          idempotentReplay: false,
        })),
      );
      for (const owner of owners) {
        expect(await walletState(db, owner.id)).toEqual({ balance: '75.00', version: 2 });
        await expectWalletIntact(db, owner.id);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'debits and credits interleaved on many wallets end at the algebraic sum',
    async () => {
      const harness = createHarness(db);
      const owners: WalletRef[] = [];
      for (let index = 0; index < DISTINCT_WALLETS; index += 1) {
        owners.push(await newWallet(db, '100.00'));
      }
      // Five bets and five wins of 10.00 each: no order can run out of balance.
      const perWallet = owners.map((owner) =>
        Array.from({ length: 10 }, (_, index) =>
          command(owner, {
            kind: index % 2 === 0 ? WagerTransactionKind.Bet : WagerTransactionKind.Win,
            money: brl('10.00'),
          }),
        ),
      );

      const outcomes = await executeAll(harness, interleave(perWallet));

      expect(
        outcomes.every(
          (outcome) =>
            outcome.type === 'RESULT' &&
            outcome.transaction.status === WagerTransactionStatus.Processed,
        ),
      ).toBe(true);
      for (const owner of owners) {
        expect(await walletState(db, owner.id)).toEqual({ balance: '100.00', version: 11 });
        await expectWalletIntact(db, owner.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(SECTION_8_ROUNDS);
  });
});
