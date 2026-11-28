import { expect } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { MikroORM } from '@mikro-orm/postgresql';
import { POOL_MAX_CONNECTIONS } from '../../../src/database/mikro-orm.config.ts';
import {
  DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  MikroOrmTransactionRunner,
  type TransactionRunnerOptions,
} from '../../../src/database/mikro-orm-transaction-runner.ts';
import type { QueueMessage } from '../../../src/messaging/application/queue-message.ts';
import { MikroOrmInboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import {
  SqsQueueConsumer,
  type SqsQueueConsumerOptions,
} from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { getCorrelationId } from '../../../src/observability/logging/request-context.ts';
import { InMemoryMetrics, seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import { SystemClock } from '../../../src/platform/system-clock.ts';
import { UuidV7IdGenerator } from '../../../src/platform/uuid-v7-id-generator.ts';
import type { ApplicationLogger, LogFields } from '../../../src/shared/application-logger.ts';
import type { CounterName, MetricLabels } from '../../../src/shared/metrics.ts';
import { ApplyWagerTransactionUseCase } from '../../../src/wagering/application/apply-wager-transaction.use-case.ts';
import { walletSlotsFor } from '../../../src/wagering/application/wallet-admission.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import { WagerTransactionMessageHandler } from '../../../src/wagering/messaging/wager-transaction-message.handler.ts';
import { ReconcileWalletUseCase } from '../../../src/wallet/application/reconcile-wallet.use-case.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import { databaseDependency } from '../../../src/workers/database-dependency.ts';
import type { TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import type { TestQueueRole, TestQueues } from '../support/queues.ts';
import { expectWalletIntact, recordHarnessLine } from '../wagering-application/support.ts';

// The consumer of the wager queue built straight from its classes (no Nest module): the real use
// case over a test database, the real handler, and SqsQueueConsumer over the test queues.

export interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
  /** The correlation id in context when the line was written, as the pino mixin would add it. */
  readonly correlationId: string | undefined;
}

/** Keeps every line in memory with the correlation id in context, and for the log sweep. */
export class CorrelatedLogger implements ApplicationLogger {
  readonly lines: LogLine[] = [];

  debug(fields: LogFields, message: string): void {
    this.keep('debug', fields, message);
  }

  info(fields: LogFields, message: string): void {
    this.keep('info', fields, message);
  }

  warn(fields: LogFields, message: string): void {
    this.keep('warn', fields, message);
  }

  error(fields: LogFields, message: string): void {
    this.keep('error', fields, message);
  }

  withMessage(message: string): LogLine[] {
    return this.lines.filter((line) => line.message === message);
  }

  private keep(level: LogLine['level'], fields: LogFields, message: string): void {
    this.lines.push({ level, fields, message, correlationId: getCorrelationId() });
    recordHarnessLine(level, message, fields);
  }
}

export interface ConsumerHarness {
  readonly runner: MikroOrmTransactionRunner;
  readonly useCase: ApplyWagerTransactionUseCase;
  readonly handler: WagerTransactionMessageHandler;
  readonly metrics: InMemoryMetrics;
  /** Lines of the use case and of every consumer built without a logger of its own. */
  readonly logger: CorrelatedLogger;
  /** A consumer of the test queues; not started. */
  consumer(
    overrides?: Partial<SqsQueueConsumerOptions>,
    logger?: ApplicationLogger,
  ): SqsQueueConsumer;
  /** A counter's value, 0 when never incremented. */
  counter(name: CounterName, labels?: MetricLabels): number;
  /** Reconciliation of the wallet: stored balance against the ledger. */
  reconcile(walletId: string): Promise<boolean>;
}

/**
 * Short long polls, a drain long enough for any test that does not test the drain, and three
 * loops, so a message that waits leaves others to receive.
 */
export const TEST_CONSUMER_OPTIONS = {
  waitTimeSeconds: 1,
  receivers: 3,
  drainTimeoutMs: 10_000,
  maxFailureDelayMs: 1_000,
} as const;

export function createConsumerHarness(
  db: TestDatabase,
  queues: TestQueues,
  runnerOptions: Partial<TransactionRunnerOptions> = {},
): ConsumerHarness {
  const runner = new MikroOrmTransactionRunner(db.orm, {
    ...DEFAULT_TRANSACTION_RUNNER_OPTIONS,
    ...runnerOptions,
  });
  const wallets = new MikroOrmWalletRepository(runner);
  const metrics = new InMemoryMetrics();
  const logger = new CorrelatedLogger();
  const useCase = new ApplyWagerTransactionUseCase({
    runner,
    wallets,
    transactions: new MikroOrmWagerTransactionRepository(runner),
    inbox: new MikroOrmInboxRepository(runner),
    outbox: new MikroOrmOutboxRepository(runner),
    clock: new SystemClock(),
    ids: new UuidV7IdGenerator(),
    metrics,
    logger,
    admission: {
      slotsPerWallet: walletSlotsFor(POOL_MAX_CONNECTIONS),
      waitTimeoutMs: DEFAULT_TRANSACTION_RUNNER_OPTIONS.lockTimeoutMs,
    },
  });
  const handler = new WagerTransactionMessageHandler(useCase, metrics, logger);
  const reconciliation = new ReconcileWalletUseCase(
    runner,
    new MikroOrmLedgerReader(runner),
    metrics,
    logger,
  );
  return {
    runner,
    useCase,
    handler,
    metrics,
    logger,
    consumer: (overrides = {}, consumerLogger = logger) =>
      new SqsQueueConsumer(
        queues.client,
        new QueueUrls(queues.client),
        handler,
        metrics,
        consumerLogger,
        {
          queueName: queues.names.queue,
          deadLetterQueueName: queues.names.dlq,
          maxReceiveCount: Number(queues.env.SQS_MAX_RECEIVE_COUNT),
          ...TEST_CONSUMER_OPTIONS,
          dependency: databaseDependency(runner),
          ...overrides,
        },
      ),
    counter: (name, labels) => metrics.snapshot().counters[seriesKey(name, labels)] ?? 0,
    reconcile: async (walletId) => {
      const outcome = await reconciliation.execute(walletId);
      return outcome.type === 'RECONCILED' && outcome.report.consistent;
    },
  };
}

/** The invariant of every test that moves a balance: by SQL and by the reconciliation. */
export async function expectInvariant(
  db: TestDatabase,
  harness: ConsumerHarness,
  walletId: string,
): Promise<void> {
  await expectWalletIntact(db, walletId);
  expect(await harness.reconcile(walletId)).toBe(true);
}

/** The QueueMessage the consumer would build from a message received with every attribute. */
export function queueMessageOf(message: Message): QueueMessage {
  if (message.MessageId === undefined || message.Body === undefined) {
    throw new Error('a received message without id or body');
  }
  return {
    brokerMessageId: message.MessageId,
    body: message.Body,
    receiveCount: Number(message.Attributes?.ApproximateReceiveCount),
    correlationId: message.MessageAttributes?.correlationId?.StringValue ?? 'no-correlation',
  };
}

/** Waits until the queue holds nothing, visible or in flight. */
export function waitUntilEmpty(
  queues: TestQueues,
  role: TestQueueRole,
  timeoutMs = 20_000,
): Promise<true> {
  return pollUntil(
    `${role} queue empty`,
    async () => {
      const { visible, notVisible } = await queues.counts(role);
      return visible === 0 && notVisible === 0 ? true : undefined;
    },
    { timeoutMs, intervalMs: 100 },
  );
}

/**
 * Receives from `role` until `count` distinct messages came back. They stay in flight for the
 * queue's visibility timeout, so each is received once.
 */
export async function receiveAll(
  queues: TestQueues,
  role: TestQueueRole,
  count: number,
): Promise<Message[]> {
  const byId = new Map<string, Message>();
  await pollUntil(
    `${count} messages received from the ${role} queue`,
    async () => {
      for (const message of await queues.receive(role, { waitTimeSeconds: 1 })) {
        if (message.MessageId !== undefined) {
          byId.set(message.MessageId, message);
        }
      }
      return byId.size >= count ? true : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 50 },
  );
  return [...byId.values()];
}

export interface HeldLock {
  /** Backend pid of the session holding the lock. */
  readonly pid: number;
  /** Commits the holding transaction, which releases the lock. */
  release(): Promise<void>;
}

/**
 * Locks the wallet row (SELECT ... FOR UPDATE) in a transaction of its own on `orm`, and holds it
 * until release(). Resolves once the lock is taken.
 */
export async function holdWalletLock(orm: MikroORM, walletId: string): Promise<HeldLock> {
  let locked: (pid: number) => void = () => {};
  const lockTaken = new Promise<number>((resolve) => {
    locked = resolve;
  });
  let release: () => void = () => {};
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holding = orm.em.fork().transactional(async (em) => {
    const [row] = await em.execute<{ pid: number }[]>(
      'SELECT pg_backend_pid() AS pid FROM wallets WHERE id = ? FOR UPDATE',
      [walletId],
    );
    if (row === undefined) {
      throw new Error(`wallet ${walletId} does not exist`);
    }
    locked(row.pid);
    await released;
  });
  // `holding` only settles before the lock is taken when it failed; its error is rethrown here.
  const pid = await Promise.race([
    lockTaken,
    holding.then(
      () => undefined,
      () => undefined,
    ),
  ]);
  if (pid === undefined) {
    await holding;
    throw new Error('the lock transaction ended before taking the lock');
  }
  return {
    pid,
    release: async () => {
      release();
      await holding;
    },
  };
}

/** Polls until a session of this database is blocked by `holder` (pg_blocking_pids). */
export function waitForBlockedBy(observer: MikroORM, holder: number): Promise<number> {
  return pollUntil(
    `a session blocked by backend ${holder}`,
    async () => {
      const rows = await observer.em.fork().execute<{ pid: number }[]>(
        `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND ?::integer = ANY(pg_blocking_pids(pid))`,
        [holder],
      );
      return rows[0]?.pid;
    },
    { timeoutMs: 20_000, intervalMs: 10 },
  );
}

/** The messageAttributes of a dead-lettered copy, as plain strings. */
export function attributesOf(message: Message): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(message.MessageAttributes ?? {}).map(([name, value]) => [
      name,
      value.StringValue,
    ]),
  );
}
