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
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { ReconcileWalletUseCase } from '../../../src/wallet/application/reconcile-wallet.use-case.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import type { TestDatabase } from '../support/database.ts';
import {
  CapturingLogger,
  expectWalletIntact,
  type Harness,
  ScriptedIdGenerator,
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
  const worker = new RetryPendingReferencesUseCase(
    runner,
    options.wallets?.(wallets) ?? wallets,
    options.transactions?.(transactions) ?? transactions,
    new MikroOrmOutboxRepository(runner),
    options.clock,
    new ScriptedIdGenerator(),
    metrics,
    logger,
    {
      maxAttempts: options.maxAttempts ?? TEST_MAX_ATTEMPTS,
      batchSize: options.batchSize ?? 20,
    },
  );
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
