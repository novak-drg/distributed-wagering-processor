import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { InsufficientFundsError } from '../../../src/shared/errors.ts';
import type { IntegrationEvent } from '../../../src/shared/integration-event.ts';
import { Money } from '../../../src/shared/money.ts';
import {
  computePayloadHash,
  type PayloadHashFields,
} from '../../../src/wagering/application/payload-hash.ts';
import { WagerTransactionProcessed } from '../../../src/wagering/domain/events/wager-transaction-processed.ts';
import { WagerTransactionRejected } from '../../../src/wagering/domain/events/wager-transaction-rejected.ts';
import {
  INTERNAL_PROVIDER_ID,
  WagerTransaction,
} from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { WalletBalanceChanged } from '../../../src/wallet/domain/events/wallet-balance-changed.ts';
import { LedgerDirection } from '../../../src/wallet/domain/ledger-direction.ts';
import { SystemLedgerEntry } from '../../../src/wallet/domain/system-ledger-entry.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import type { WalletLedgerEntry } from '../../../src/wallet/domain/wallet-ledger-entry.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId, walletBalances } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';

// Section 8 at the persistence level. Every attempt is its own runner transaction on its own pooled
// connection, all started at once. Overlap is proven with what PostgreSQL reports about lock waits,
// read through a second connection pool so the probes never queue behind the runs they watch;
// nothing sleeps to force an order.

const PROVIDER = 'provider-a';
const CURRENCY = 'BRL';
const ROUND_ID = 'round-987';
const GAME_ID = 'fortune-chimp';
/** Section 13, concurrency scenario 1. */
const PARALLEL = 50;
/** Section 8 asks for at least 20 repetitions of the two-bet race. */
const ROUNDS = 25;
/** Sessions seen waiting for a lock while the first holder keeps the wallet, in the 50-run tests. */
const WAITERS = 5;
const LOCK_NOT_AVAILABLE = '55P03';
const TIMEOUT_MS = 60_000;

let db: TestDatabase;
let observer: MikroORM;
let wallets: MikroOrmWalletRepository;
let ledger: MikroOrmLedgerReader;
let transactions: MikroOrmWagerTransactionRepository;
let outbox: MikroOrmOutboxRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  // Its own context name: under the default one, a probe made inside a runner transaction would
  // resolve to that transaction's EntityManager and queue on the pool it is meant to watch.
  observer = await MikroORM.init({ ...buildMikroOrmOptions(db.config), contextName: 'observer' });
  wallets = new MikroOrmWalletRepository(db.runner);
  ledger = new MikroOrmLedgerReader(db.runner);
  transactions = new MikroOrmWagerTransactionRepository(db.runner);
  outbox = new MikroOrmOutboxRepository(db.runner);
});

afterAll(async () => {
  // drop() does not force: the observer's connections must be gone first.
  await observer?.close(true);
  await db?.drop();
});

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

function brl(amount: string): Money {
  return Money.from({ amount, currency: CURRENCY });
}

// ---- wallets and requests ------------------------------------------------------------------

/** Opens a wallet with a positive balance: wallet, OPENING transaction and entry in one run. */
async function openWallet(balance: string): Promise<Wallet> {
  const money = brl(balance);
  const openingTransactionId = newId();
  const { wallet, openingEntry } = Wallet.open({
    id: newId(),
    playerId: `player-${newId()}`,
    initialBalance: money,
    at: new Date(),
    openingTransactionId,
    openingEntryId: newId(),
  });
  if (openingEntry === undefined) {
    throw new Error('openWallet needs a positive balance');
  }
  const opening = WagerTransaction.createOpening({
    id: openingTransactionId,
    walletId: wallet.id,
    playerId: wallet.playerId,
    money,
    at: wallet.createdAt,
    payloadHash: computePayloadHash({
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening:${wallet.id}`,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      money,
    }),
  });
  await db.runner.run(async () => {
    await wallets.insert(wallet);
    await transactions.insert(opening);
    await wallets.appendOpeningEntry(
      openingEntry,
      SystemLedgerEntry.counterpartOf(openingEntry, opening.systemAccountFor()),
    );
  });
  return wallet;
}

type MovingKind = WagerTransactionKind.Bet | WagerTransactionKind.Win;

interface WagerRequest {
  walletId: string;
  playerId: string;
  kind: MovingKind;
  money: Money;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
}

function request(wallet: Wallet, kind: MovingKind, amount: string): WagerRequest {
  const externalTransactionId = `ext-${newId()}`;
  const fields: PayloadHashFields = {
    providerId: PROVIDER,
    externalTransactionId,
    playerId: wallet.playerId,
    walletId: wallet.id,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind,
    money: brl(amount),
  };
  return {
    walletId: wallet.id,
    playerId: wallet.playerId,
    kind,
    money: fields.money,
    externalTransactionId,
    idempotencyKey: `${PROVIDER}:${externalTransactionId}`,
    payloadHash: computePayloadHash(fields),
  };
}

interface Outcome {
  transactionId: string;
  status: WagerTransactionStatus;
  replayed: boolean;
}

function move(
  wallet: Wallet,
  transaction: WagerTransaction,
  at: Date,
): WalletLedgerEntry | undefined {
  const movement = {
    money: transaction.money,
    transactionId: transaction.id,
    entryId: newId(),
    at,
  };
  try {
    const entry =
      transaction.kind === WagerTransactionKind.Bet
        ? wallet.debit(movement)
        : wallet.credit(movement);
    transaction.markProcessed(undefined, wallet.balance, at);
    return entry;
  } catch (error) {
    if (!(error instanceof InsufficientFundsError)) {
      throw error;
    }
    transaction.reject(transaction.insufficientFundsFailureCode(), wallet.balance, at);
    return undefined;
  }
}

function eventsOf(
  wallet: Wallet,
  transaction: WagerTransaction,
  entry: WalletLedgerEntry | undefined,
  at: Date,
): IntegrationEvent<unknown>[] {
  const context = () => ({ eventId: newId(), correlationId: transaction.id, occurredAt: at });
  if (entry === undefined) {
    return [WagerTransactionRejected.from(transaction, context())];
  }
  return [
    WagerTransactionProcessed.from(transaction, context()),
    WalletBalanceChanged.from(wallet, entry, context()),
  ];
}

/**
 * The smallest idempotent flow over the repositories, inside the current runner transaction (not
 * the use case): lock the wallet, look the key up, then replay what is stored or apply the request
 * in the order the triggers demand. `afterLock` runs while the lock is held.
 */
async function submit(
  wager: WagerRequest,
  afterLock: () => Promise<void> = async () => {},
): Promise<Outcome> {
  const wallet = await wallets.lockById(wager.walletId);
  if (wallet === undefined) {
    throw new Error('the wallet does not exist');
  }
  await afterLock();
  const stored = await transactions.findByIdempotencyKey(wager.idempotencyKey);
  if (stored !== undefined) {
    if (!stored.matchesPayload(wager.payloadHash)) {
      throw new Error('same idempotency key with another payload');
    }
    return { transactionId: stored.id, status: stored.status, replayed: true };
  }
  const at = new Date();
  const transaction = WagerTransaction.create({
    id: newId(),
    providerId: PROVIDER,
    externalTransactionId: wager.externalTransactionId,
    idempotencyKey: wager.idempotencyKey,
    payloadHash: wager.payloadHash,
    walletId: wager.walletId,
    playerId: wager.playerId,
    roundId: ROUND_ID,
    gameId: GAME_ID,
    kind: wager.kind,
    money: wager.money,
    createdAt: at,
  });
  const entry = move(wallet, transaction, at);
  await transactions.insert(transaction);
  if (entry !== undefined) {
    await wallets.applyMovement(
      wallet,
      entry,
      SystemLedgerEntry.counterpartOf(entry, transaction.systemAccountFor()),
    );
  }
  await outbox.insertAll(
    eventsOf(wallet, transaction, entry, at).map((event) => OutboxMessage.enqueue(event)),
  );
  return { transactionId: transaction.id, status: transaction.status, replayed: false };
}

// ---- parallel runs and lock probes ---------------------------------------------------------

async function observe<T>(query: string, params: readonly unknown[] = []): Promise<T[]> {
  return observer.em.fork().execute<T[]>(query, [...params]);
}

async function backendPid(): Promise<number> {
  const [row] = await db.runner
    .transactionalEntityManager()
    .execute<{ pid: number }[]>('SELECT pg_backend_pid() AS pid');
  if (row === undefined) {
    throw new Error('pg_backend_pid() returned no row');
  }
  return row.pid;
}

/**
 * Polls until at least `minimum` sessions of this database wait for a lock and, when `holder` is
 * given, one of them is blocked by that backend. Returns how many were waiting.
 */
async function waitForLockWaiters(minimum: number, holder?: number): Promise<number> {
  return pollUntil(
    `${minimum} sessions waiting for a lock`,
    async () => {
      const [row] = await observe<{ waiting: number; blocked_by_holder: number }>(
        `SELECT count(*)::integer AS waiting,
                count(*) FILTER (WHERE ?::integer = ANY(pg_blocking_pids(pid)))::integer AS blocked_by_holder
           FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        [holder ?? 0],
      );
      if (row === undefined || row.waiting < minimum) {
        return undefined;
      }
      return holder === undefined || row.blocked_by_holder >= 1 ? row.waiting : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 5 },
  );
}

/** Tries to lock the wallet row from the observer without waiting; returns the outcome. */
async function nowaitLockState(walletId: string): Promise<string> {
  try {
    await observe('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}

type Attempt<T> = (afterLock: () => Promise<void>) => Promise<T>;

interface ParallelRun<T> {
  /** In the order the attempts were given. */
  results: T[];
  /** Backend pids of the connections that ran an attempt. */
  connections: Set<number>;
  /** Attempt indexes in the order they got the wallet lock, which is their commit order. */
  lockOrder: number[];
  /** Sessions seen waiting for a lock while the first holder kept the wallet. */
  waitersSeen: number;
}

/**
 * Runs every attempt in its own runner transaction, all at once. The first attempt to get its lock
 * keeps it until PostgreSQL reports `waiters` sessions waiting, one of them blocked by the holder
 * itself, so the attempts provably overlap.
 */
async function runInParallel<T>(attempts: Attempt<T>[], waiters: number): Promise<ParallelRun<T>> {
  const connections = new Set<number>();
  const lockOrder: number[] = [];
  let waitersSeen = 0;
  const settled = await Promise.allSettled(
    attempts.map((attempt, index) =>
      db.runner.run(async () => {
        const pid = await backendPid();
        connections.add(pid);
        return attempt(async () => {
          lockOrder.push(index);
          if (lockOrder.length === 1) {
            waitersSeen = await waitForLockWaiters(waiters, pid);
          }
        });
      }),
    ),
  );
  const results: T[] = [];
  for (const result of settled) {
    if (result.status === 'rejected') {
      throw result.reason;
    }
    results.push(result.value);
  }
  return { results, connections, lockOrder, waitersSeen };
}

function inLockOrder<T>(run: ParallelRun<T>): T[] {
  return run.lockOrder.map((index) => {
    const result = run.results[index];
    if (result === undefined) {
      throw new Error(`no result for attempt ${index}`);
    }
    return result;
  });
}

// ---- what is stored ------------------------------------------------------------------------

interface StoredTransaction {
  id: string;
  kind: string;
  status: string;
  amount: string;
  failureCode: string | null;
  observedBalance: string | null;
}

async function transactionsOf(walletId: string): Promise<StoredTransaction[]> {
  const rows = await db.sql<{
    id: string;
    kind: string;
    status: string;
    amount: string;
    failure_code: string | null;
    observed_balance: string | null;
  }>(
    `SELECT id, kind, status, amount::text AS amount, failure_code,
            observed_balance_amount::text AS observed_balance
       FROM wager_transactions
      WHERE wallet_id = ? AND kind <> 'OPENING'
      ORDER BY id`,
    [walletId],
  );
  return rows.map((row) => ({
    id: row.id,
    kind: row.kind,
    status: row.status,
    amount: row.amount,
    failureCode: row.failure_code,
    observedBalance: row.observed_balance,
  }));
}

function sumOf(rows: readonly StoredTransaction[]): Money {
  return rows.reduce((total, row) => total.add(brl(row.amount)), Money.zero(CURRENCY));
}

/**
 * Section 13 invariant plus the shape of the ledger: versions 1..n with no gap and no repeat, each
 * entry starting where the previous one ended, no negative balance anywhere, and the wallet row,
 * the reconstructed balance and the ledger summary all at `expectedBalance`.
 */
async function expectLedgerIntact(
  walletId: string,
  expectedBalance: string,
): Promise<WalletLedgerEntry[]> {
  const wallet = await wallets.findById(walletId);
  const entries = await ledger.listEntries(walletId, { limit: 1_000 });

  expect(entries.map((entry) => entry.walletVersion)).toEqual(
    Array.from({ length: entries.length }, (_, index) => index + 1),
  );
  expect(entries[0]?.balanceBefore.toJSON().amount).toBe('0.00');
  const breaks = entries.flatMap((entry, index) => {
    const previous = entries[index - 1];
    return previous !== undefined && !entry.balanceBefore.equals(previous.balanceAfter)
      ? [entry.walletVersion]
      : [];
  });
  expect(breaks).toEqual([]);
  const negative = entries.filter(
    (entry) => entry.balanceBefore.isNegative() || entry.balanceAfter.isNegative(),
  );
  expect(negative).toEqual([]);
  expect(entries.at(-1)?.balanceAfter.toJSON().amount).toBe(expectedBalance);

  expect({ balance: wallet?.balance.toJSON().amount, version: wallet?.version }).toEqual({
    balance: expectedBalance,
    version: entries.length,
  });
  const balances = await walletBalances(db, walletId);
  expect(balances.stored).toBe(balances.reconstructed);
  expect(balances.stored).toBe(expectedBalance);
  const summary = (await ledger.balanceAndSummary(walletId))?.summary;
  expect(summary?.totalCredits.subtract(summary.totalDebits).toJSON().amount).toBe(expectedBalance);
  return entries;
}

/** One outbox event per outcome: Processed and BalanceChanged per move, Rejected per rejection. */
async function expectEvents(
  walletId: string,
  counts: { processed: number; rejected: number },
): Promise<void> {
  const rows = await db.sql<{ event_type: string; count: number }>(
    `SELECT event_type, count(*)::integer AS count
       FROM outbox_messages
      WHERE payload -> 'data' ->> 'walletId' = ?
      GROUP BY event_type`,
    [walletId],
  );
  const expected: Record<string, number> = {};
  if (counts.processed > 0) {
    expected.WagerTransactionProcessed = counts.processed;
    expected.WalletBalanceChanged = counts.processed;
  }
  if (counts.rejected > 0) {
    expected.WagerTransactionRejected = counts.rejected;
  }
  expect(Object.fromEntries(rows.map((row) => [row.event_type, row.count]))).toEqual(expected);
}

/** The statuses a strictly serial execution in `order` would produce, and its final balance. */
function serialOracle(
  opening: string,
  order: readonly WagerRequest[],
): { statuses: WagerTransactionStatus[]; balance: string } {
  let balance = brl(opening);
  const statuses = order.map((wager) => {
    if (wager.kind === WagerTransactionKind.Win) {
      balance = balance.add(wager.money);
      return WagerTransactionStatus.Processed;
    }
    if (balance.isLessThan(wager.money)) {
      return WagerTransactionStatus.Rejected;
    }
    balance = balance.subtract(wager.money);
    return WagerTransactionStatus.Processed;
  });
  return { statuses, balance: balance.toJSON().amount };
}

function requestsInLockOrder(
  run: ParallelRun<unknown>,
  requests: readonly WagerRequest[],
): WagerRequest[] {
  return run.lockOrder.map((index) => {
    const wager = requests[index];
    if (wager === undefined) {
      throw new Error(`no request for attempt ${index}`);
    }
    return wager;
  });
}

// ---- tests ---------------------------------------------------------------------------------

describe('section 8: two bets of 80.00 against 100.00 at the same time', () => {
  it(
    `processes exactly one and rejects the other, on each of ${ROUNDS} new wallets`,
    async () => {
      for (let round = 0; round < ROUNDS; round += 1) {
        const wallet = await openWallet('100.00');
        const bets = [
          request(wallet, WagerTransactionKind.Bet, '80.00'),
          request(wallet, WagerTransactionKind.Bet, '80.00'),
        ];

        const run = await runInParallel(
          bets.map((bet) => (afterLock) => submit(bet, afterLock)),
          1,
        );

        expect(run.connections.size).toBe(2);
        expect(run.waitersSeen).toBeGreaterThanOrEqual(1);
        // The first to lock debits; the other waited for that commit and then saw 20.00.
        expect(inLockOrder(run).map((outcome) => outcome.status)).toEqual([
          WagerTransactionStatus.Processed,
          WagerTransactionStatus.Rejected,
        ]);
        const stored = await transactionsOf(wallet.id);
        expect(
          stored.map((row) => [row.status, row.failureCode, row.observedBalance]).sort(),
        ).toEqual([
          ['PROCESSED', null, '20.00'],
          ['REJECTED', 'INSUFFICIENT_FUNDS', '20.00'],
        ]);
        const entries = await expectLedgerIntact(wallet.id, '20.00');
        expect(entries.filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(
          1,
        );
        expect(entries).toHaveLength(2);
        await expectEvents(wallet.id, { processed: 1, rejected: 1 });

        // Retrying both requests, in parallel again, replays the stored results and debits nothing.
        const replays = await Promise.all(bets.map((bet) => db.runner.run(() => submit(bet))));
        expect(replays).toEqual(run.results.map((outcome) => ({ ...outcome, replayed: true })));
        await expectLedgerIntact(wallet.id, '20.00');
        expect(await transactionsOf(wallet.id)).toHaveLength(2);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'holds on 20 wallets raced at once, 40 transactions in one burst',
    async () => {
      const opened = await Promise.all(Array.from({ length: 20 }, () => openWallet('100.00')));
      const bets = opened.flatMap((wallet) => [
        request(wallet, WagerTransactionKind.Bet, '80.00'),
        request(wallet, WagerTransactionKind.Bet, '80.00'),
      ]);

      const run = await runInParallel(
        bets.map((bet) => (afterLock) => submit(bet, afterLock)),
        1,
      );

      expect(run.connections.size).toBeGreaterThan(1);
      for (const wallet of opened) {
        const stored = await transactionsOf(wallet.id);
        expect(stored.map((row) => [row.status, row.failureCode]).sort()).toEqual([
          ['PROCESSED', null],
          ['REJECTED', 'INSUFFICIENT_FUNDS'],
        ]);
        const entries = await expectLedgerIntact(wallet.id, '20.00');
        expect(entries.filter((entry) => entry.direction === LedgerDirection.Debit)).toHaveLength(
          1,
        );
      }
    },
    TIMEOUT_MS,
  );
});

describe('a hot wallet', () => {
  it(
    `lets exactly 33 of ${PARALLEL} parallel debits of 3.00 through 100.00, in a gapless ledger`,
    async () => {
      const wallet = await openWallet('100.00');
      const bets = Array.from({ length: PARALLEL }, () =>
        request(wallet, WagerTransactionKind.Bet, '3.00'),
      );

      const run = await runInParallel(
        bets.map((bet) => (afterLock) => submit(bet, afterLock)),
        WAITERS,
      );

      expect(run.connections.size).toBeGreaterThan(WAITERS);
      expect(run.waitersSeen).toBeGreaterThanOrEqual(WAITERS);
      // 33 × 3.00 = 99.00 fits in 100.00; a 34th debit would need 102.00. The first 33 to get
      // the lock are the ones that debit, as a serial execution in that order would.
      const oracle = serialOracle('100.00', requestsInLockOrder(run, bets));
      expect(oracle.balance).toBe('1.00');
      expect(inLockOrder(run).map((outcome) => outcome.status)).toEqual(oracle.statuses);
      const stored = await transactionsOf(wallet.id);
      expect(stored.filter((row) => row.status === 'PROCESSED')).toHaveLength(33);
      const rejected = stored.filter((row) => row.status === 'REJECTED');
      expect(rejected).toHaveLength(17);
      expect(new Set(rejected.map((row) => `${row.failureCode} ${row.observedBalance}`))).toEqual(
        new Set(['INSUFFICIENT_FUNDS 1.00']),
      );

      const entries = await expectLedgerIntact(wallet.id, '1.00');
      expect(entries).toHaveLength(34);
      expect(
        entries
          .slice(1)
          .filter(
            (entry) =>
              entry.direction !== LedgerDirection.Debit || entry.money.toJSON().amount !== '3.00',
          ),
      ).toEqual([]);
      await expectEvents(wallet.id, { processed: 33, rejected: 17 });
    },
    TIMEOUT_MS,
  );
});

describe('the same bet many times', () => {
  it(
    `debits once for the same bet sent ${PARALLEL} times in parallel`,
    async () => {
      const wallet = await openWallet('100.00');
      // Same idempotency key and payload every time; each attempt would create its own row id.
      const bet = request(wallet, WagerTransactionKind.Bet, '25.00');

      const run = await runInParallel(
        Array.from(
          { length: PARALLEL },
          () => (afterLock: () => Promise<void>) => submit(bet, afterLock),
        ),
        WAITERS,
      );

      expect(run.connections.size).toBeGreaterThan(WAITERS);
      expect(run.waitersSeen).toBeGreaterThanOrEqual(WAITERS);
      const [first, ...rest] = inLockOrder(run);
      if (first === undefined) {
        throw new Error('no attempt got the lock');
      }
      expect(first.replayed).toBe(false);
      expect(first.status).toBe(WagerTransactionStatus.Processed);
      // Every later attempt waited for the lock, found the key and replayed the same result.
      expect(rest).toHaveLength(PARALLEL - 1);
      expect(
        rest.filter(
          (outcome) =>
            !outcome.replayed ||
            outcome.transactionId !== first.transactionId ||
            outcome.status !== WagerTransactionStatus.Processed,
        ),
      ).toEqual([]);

      const stored = await transactionsOf(wallet.id);
      expect(stored.map((row) => [row.id, row.status])).toEqual([
        [first.transactionId, 'PROCESSED'],
      ]);
      const entries = await expectLedgerIntact(wallet.id, '75.00');
      expect(entries).toHaveLength(2);
      await expectEvents(wallet.id, { processed: 1, rejected: 0 });
    },
    TIMEOUT_MS,
  );
});

describe('different wallets', () => {
  it(
    'moves different wallets at the same time, none waiting for another',
    async () => {
      const opened = await Promise.all([1, 2, 3, 4, 5].map(() => openWallet('100.00')));
      const bystander = await openWallet('100.00');
      const amounts = ['1.00', '2.00', '3.00', '4.00', '5.00'];
      const amountOf = (index: number) => amounts[index] ?? '';
      const holding = opened.map(() => signal());
      const release = signal();

      // One transaction per wallet takes that wallet's lock and keeps it.
      const holders = opened.map((wallet, index) =>
        db.runner.run(() =>
          submit(request(wallet, WagerTransactionKind.Bet, amountOf(index)), async () => {
            holding[index]?.resolve();
            await release.promise;
          }),
        ),
      );
      let queued: Promise<Outcome>[] = [];
      try {
        await Promise.all(holding.map((held) => held.promise));
        // Five wallet locks held at the same moment, each by its own transaction.
        for (const wallet of opened) {
          expect(await nowaitLockState(wallet.id)).toBe(LOCK_NOT_AVAILABLE);
        }
        // A wallet nobody holds moves while the five are still locked.
        const free = await db.runner.run(() =>
          submit(request(bystander, WagerTransactionKind.Bet, '10.00')),
        );
        expect(free.status).toBe(WagerTransactionStatus.Processed);
        // Nine more debits per wallet, interleaved across wallets, queue behind each holder.
        queued = Array.from({ length: 9 }, () =>
          opened.map((wallet, index) => request(wallet, WagerTransactionKind.Bet, amountOf(index))),
        )
          .flat()
          .map((wager) => db.runner.run(() => submit(wager)));
        await waitForLockWaiters(3);
      } finally {
        release.resolve();
        await Promise.allSettled([...holders, ...queued]);
      }

      const outcomes = await Promise.all([...holders, ...queued]);
      expect(outcomes).toHaveLength(50);
      expect(
        outcomes.filter((outcome) => outcome.status !== WagerTransactionStatus.Processed),
      ).toEqual([]);
      const expected = ['90.00', '80.00', '70.00', '60.00', '50.00'];
      for (const [index, wallet] of opened.entries()) {
        const entries = await expectLedgerIntact(wallet.id, expected[index] ?? '');
        expect(entries).toHaveLength(11);
        await expectEvents(wallet.id, { processed: 10, rejected: 0 });
      }
      await expectLedgerIntact(bystander.id, '90.00');
    },
    TIMEOUT_MS,
  );
});

describe('credits and debits on one wallet', () => {
  it(
    'ends at the algebraic sum of what was processed',
    async () => {
      const wallet = await openWallet('50.00');
      // 30 debits of 7.00 and 20 credits of 4.00, interleaved.
      const requests = Array.from({ length: PARALLEL }, (_, index) =>
        index % 5 < 3
          ? request(wallet, WagerTransactionKind.Bet, '7.00')
          : request(wallet, WagerTransactionKind.Win, '4.00'),
      );

      const run = await runInParallel(
        requests.map((wager) => (afterLock) => submit(wager, afterLock)),
        WAITERS,
      );

      expect(run.connections.size).toBeGreaterThan(WAITERS);
      expect(run.waitersSeen).toBeGreaterThanOrEqual(WAITERS);
      // Each outcome is the one a serial execution in lock order would give.
      const oracle = serialOracle('50.00', requestsInLockOrder(run, requests));
      expect(inLockOrder(run).map((outcome) => outcome.status)).toEqual(oracle.statuses);

      const stored = await transactionsOf(wallet.id);
      const wins = stored.filter((row) => row.kind === 'WIN');
      const bets = stored.filter((row) => row.kind === 'BET');
      expect(wins).toHaveLength(20);
      expect(bets).toHaveLength(30);
      // A credit never fails.
      expect(wins.filter((row) => row.status !== 'PROCESSED')).toEqual([]);
      const processedBets = bets.filter((row) => row.status === 'PROCESSED');
      const rejectedBets = bets.filter((row) => row.status === 'REJECTED');
      expect(processedBets.length + rejectedBets.length).toBe(30);
      // 50.00 + 20 × 4.00 = 130.00 covers at most 18 debits of 7.00.
      expect(processedBets.length).toBeLessThanOrEqual(18);
      // A rejected debit saw less than 7.00 when it got the lock.
      expect(
        rejectedBets.filter(
          (row) =>
            row.failureCode !== 'INSUFFICIENT_FUNDS' ||
            !brl(row.observedBalance ?? '0.00').isLessThan(brl('7.00')),
        ),
      ).toEqual([]);

      const algebraicSum = brl('50.00').add(sumOf(wins)).subtract(sumOf(processedBets));
      expect(algebraicSum.toJSON().amount).toBe(oracle.balance);
      const entries = await expectLedgerIntact(wallet.id, algebraicSum.toJSON().amount);
      expect(entries).toHaveLength(1 + wins.length + processedBets.length);
      await expectEvents(wallet.id, {
        processed: wins.length + processedBets.length,
        rejected: rejectedBets.length,
      });
    },
    TIMEOUT_MS,
  );
});

describe('section 13 invariant', () => {
  it('holds for every wallet in this file, and no ledger entry is negative', async () => {
    const [summary] = await db.sql<{ wallets: number; diverging: number; negative: number }>(
      `SELECT (SELECT count(*)::integer FROM wallets) AS wallets,
              (SELECT count(*)::integer
                 FROM wallets w
                WHERE w.balance <> COALESCE((
                        SELECT SUM(CASE e.direction WHEN 'CREDIT' THEN e.amount ELSE -e.amount END)
                          FROM wallet_ledger_entries e
                         WHERE e.wallet_id = w.id), 0)) AS diverging,
              (SELECT count(*)::integer
                 FROM wallet_ledger_entries
                WHERE balance_before < 0 OR balance_after < 0) AS negative`,
    );

    expect(summary?.wallets).toBeGreaterThan(50);
    expect(summary?.diverging).toBe(0);
    expect(summary?.negative).toBe(0);
  });
});
