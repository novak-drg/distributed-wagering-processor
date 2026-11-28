import { expect } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { InMemoryMetrics, seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type { Clock } from '../../../src/shared/clock.ts';
import type { CounterName, MetricLabels } from '../../../src/shared/metrics.ts';
import type {
  ApplyContext,
  ApplyWagerTransactionOutcome,
  SubmitWagerTransactionCommand,
} from '../../../src/wagering/application/apply-wager-transaction.contract.ts';
import type { RetryPendingReferencesReport } from '../../../src/wagering/application/retry-pending-references.contract.ts';
import { RetryPendingReferencesUseCase } from '../../../src/wagering/application/retry-pending-references.use-case.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { ReconcileWalletUseCase } from '../../../src/wallet/application/reconcile-wallet.use-case.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import type { TestDatabase } from '../support/database.ts';
import {
  brl,
  CapturingLogger,
  command,
  createHarness,
  expectWalletIntact,
  FixedClock,
  type Harness,
  newWallet,
  ScriptedIdGenerator,
  type WalletRef,
} from '../wagering-application/support.ts';

// The reference retry worker built from the real repositories over a test database, as one
// instance of the service would run it, plus what the tests read back.

/** The retry limit of every test: two retries, then the third evaluation decides. */
export const TEST_MAX_ATTEMPTS = 2;

export const ARRIVAL: ApplyContext = { correlationId: 'correlation-arrival' };

export const EMPTY_REPORT: RetryPendingReferencesReport = {
  examined: 0,
  processed: 0,
  rejected: 0,
  rescheduled: 0,
  failed: 0,
  skipped: 0,
};

export interface WorkerOptions {
  readonly clock: Clock;
  /** Defaults to the test database's runner; the repositories are built over it. */
  readonly runner?: MikroOrmTransactionRunner;
  /** Replaces the wallet repository, built from the real one over the runner. */
  readonly wallets?: (real: WalletRepository) => WalletRepository;
  readonly transactions?: (real: WagerTransactionRepository) => WagerTransactionRepository;
  readonly maxAttempts?: number;
  readonly batchSize?: number;
}

export interface Worker {
  readonly worker: RetryPendingReferencesUseCase;
  readonly metrics: InMemoryMetrics;
  readonly logger: CapturingLogger;
}

export function createWorker(db: TestDatabase, options: WorkerOptions): Worker {
  const runner = options.runner ?? db.runner;
  const wallets = new MikroOrmWalletRepository(runner);
  const transactions = new MikroOrmWagerTransactionRepository(runner);
  const metrics = new InMemoryMetrics();
  const logger = new CapturingLogger();
  const worker = new RetryPendingReferencesUseCase({
    runner,
    wallets: options.wallets?.(wallets) ?? wallets,
    transactions: options.transactions?.(transactions) ?? transactions,
    outbox: new MikroOrmOutboxRepository(runner),
    clock: options.clock,
    ids: new ScriptedIdGenerator(),
    metrics,
    logger,
    options: {
      maxAttempts: options.maxAttempts ?? TEST_MAX_ATTEMPTS,
      batchSize: options.batchSize ?? 20,
    },
  });
  return { worker, metrics, logger };
}

/** A runner of its own over `orm`, for an instance with its own connections or its own timeouts. */
export function runnerOver(orm: MikroORM, lockTimeoutMs = 5_000): MikroOrmTransactionRunner {
  return new MikroOrmTransactionRunner(orm, {
    lockTimeoutMs,
    statementTimeoutMs: 15_000,
    idleInTransactionTimeoutMs: 30_000,
  });
}

/** The report of a pass with only the given counts set. */
export function report(
  counts: Partial<RetryPendingReferencesReport>,
): RetryPendingReferencesReport {
  return { ...EMPTY_REPORT, ...counts };
}

/** Applies `command` through the apply use case and returns the stored transaction. */
export async function arrive(
  harness: Harness,
  command: SubmitWagerTransactionCommand,
): Promise<WagerTransaction> {
  const outcome: ApplyWagerTransactionOutcome = await harness.useCase.execute(command, ARRIVAL);
  if (outcome.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome.type}`);
  }
  return outcome.transaction;
}

export function at(start: Date, offsetMs: number): Date {
  return new Date(start.getTime() + offsetMs);
}

export function counter(
  metrics: InMemoryMetrics,
  name: CounterName,
  labels?: MetricLabels,
): number {
  return metrics.snapshot().counters[seriesKey(name, labels)] ?? 0;
}

/** How many transactions still wait for their reference, in the whole database. */
export async function waitingCount(db: TestDatabase): Promise<number> {
  const [row] = await db.sql<{ count: number }>(
    "SELECT count(*)::integer AS count FROM wager_transactions WHERE status = 'PENDING_REFERENCE'",
  );
  return row?.count ?? -1;
}

/** The log lines with `message`, in order. */
export function linesOf(logger: CapturingLogger, message: string): CapturingLogger['lines'] {
  return logger.lines.filter((line) => line.message === message);
}

/** No line carries a playerId, an amount or any of the given texts. */
export function expectNothingSensitive(
  logger: CapturingLogger,
  forbidden: readonly string[],
): void {
  const logged = JSON.stringify(logger.lines);
  for (const text of forbidden) {
    expect(logged).not.toContain(text);
  }
  expect(logged).not.toContain('playerId');
  expect(logged).not.toMatch(/"(money|amount|balance|observedBalance)"/);
}

/** The section 13 invariant by SQL (and the shape of the ledger) and by the reconciliation. */
export async function expectReconciled(db: TestDatabase, walletId: string): Promise<void> {
  await expectWalletIntact(db, walletId);
  const reconcile = new ReconcileWalletUseCase(
    db.runner,
    new MikroOrmWalletRepository(db.runner),
    new MikroOrmLedgerReader(db.runner),
    new InMemoryMetrics(),
    new CapturingLogger(),
  );
  const outcome = await reconcile.execute(walletId);
  expect(outcome.type === 'RECONCILED' && outcome.report.consistent).toBe(true);
}

export interface Signal {
  readonly promise: Promise<void>;
  resolve(): void;
}

export function signal(): Signal {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Takes the wallet's row lock on a connection of `orm` and keeps it until `release`. `pid` is that
 * connection's backend, for pg_blocking_pids.
 */
export async function holdWalletLock(
  orm: MikroORM,
  walletId: string,
): Promise<{ pid: number; release(): Promise<void> }> {
  let reportPid: (pid: number) => void = () => {};
  const locked = new Promise<number>((resolve) => {
    reportPid = resolve;
  });
  const release = signal();
  const holding = orm.em.fork().transactional(async (em) => {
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

export interface WaitingChain {
  readonly wallet: WalletRef;
  /** A WIN that waited once for its BET, which has arrived since: due at start + 3 000. */
  readonly win: WagerTransaction;
  /** A ROLLBACK of that WIN, which found it waiting once: due at start + 3 010, right after it. */
  readonly rollback: WagerTransaction;
  /** A REFUND of another wallet whose BET has arrived: due at start + 3 010 too, after the ROLLBACK. */
  readonly other: WagerTransaction;
  readonly otherWallet: WalletRef;
}

/**
 * Two transactions of one wallet where the second depends on the first, both at their last attempt
 * (the retry limit of the workers that see them must be 1), plus one transaction of another wallet.
 * Settled in order, the WIN is PROCESSED and then the ROLLBACK undoes it.
 */
export async function waitingChain(db: TestDatabase, start: Date): Promise<WaitingChain> {
  const clock = new FixedClock(start);
  const arrivals = createHarness(db, { clock });
  const wallet = await newWallet(db, '100.00');
  const otherWallet = await newWallet(db, '100.00');
  const betId = `ext-bet-${Bun.randomUUIDv7()}`;
  const winId = `ext-win-${Bun.randomUUIDv7()}`;
  const otherBetId = `ext-bet-${Bun.randomUUIDv7()}`;
  const win = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Win,
      externalTransactionId: winId,
      referenceExternalTransactionId: betId,
      money: brl('10.00'),
    }),
  );
  clock.set(at(start, 10));
  const rollback = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Rollback,
      referenceExternalTransactionId: winId,
      money: brl('10.00'),
    }),
  );
  // One retry each before the BET arrives: the WIN, then the ROLLBACK, which finds it waiting.
  for (const offset of [1_000, 1_010]) {
    const retry = createWorker(db, { clock: new FixedClock(at(start, offset)), maxAttempts: 1 });
    expect(await retry.worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
  }
  clock.set(at(start, 2_000));
  await arrive(arrivals, command(wallet, { externalTransactionId: betId, money: brl('25.00') }));
  clock.set(at(start, 2_010));
  const other = await arrive(
    arrivals,
    command(otherWallet, {
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: otherBetId,
      money: brl('10.00'),
    }),
  );
  await arrive(
    arrivals,
    command(otherWallet, { externalTransactionId: otherBetId, money: brl('10.00') }),
  );
  return { wallet, win, rollback, other, otherWallet };
}
