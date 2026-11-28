import type { SQSClient } from '@aws-sdk/client-sqs';
import {
  type BeforeApplicationShutdown,
  Global,
  Inject,
  Module,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/env.schema.ts';
import { DatabaseModule } from '../database/database.module.ts';
import { OutboxPublisher } from '../messaging/application/outbox-publisher.ts';
import { OUTBOX_REPOSITORY, type OutboxRepository } from '../messaging/domain/outbox-repository.ts';
import { MessagingPersistenceModule } from '../messaging/infrastructure/persistence/messaging-persistence.module.ts';
import { QueueUrls } from '../messaging/sqs/queue-urls.ts';
import { SQS_CLIENT } from '../messaging/sqs/sqs.module.ts';
import { SqsEventPublisher } from '../messaging/sqs/sqs-event-publisher.ts';
import { SqsQueueConsumer } from '../messaging/sqs/sqs-queue-consumer.ts';
import { type PassResult, PollingLoop } from '../platform/polling-loop.ts';
import { APPLICATION_LOGGER, type ApplicationLogger } from '../shared/application-logger.ts';
import { CLOCK, type Clock } from '../shared/clock.ts';
import { METRICS, type Metrics } from '../shared/metrics.ts';
import { TRANSACTION_RUNNER, type TransactionRunner } from '../shared/transaction-runner.ts';
import {
  APPLY_WAGER_TRANSACTION,
  type ApplyWagerTransaction,
} from '../wagering/application/apply-wager-transaction.contract.ts';
import {
  RETRY_PENDING_REFERENCES,
  type RetryPendingReferences,
} from '../wagering/application/retry-pending-references.contract.ts';
import { WagerTransactionMessageHandler } from '../wagering/messaging/wager-transaction-message.handler.ts';
import { WageringModule } from '../wagering/wagering.module.ts';
import { databaseDependency } from './database-dependency.ts';
import {
  DEFAULT_WORKERS_OPTIONS,
  WORKERS_OPTIONS,
  type WorkersOptions,
} from './workers.options.ts';

/** What the module needs of a background worker. */
export interface BackgroundWorker {
  /** Starts the worker without waiting for it; calling it while it runs does nothing. */
  start(): void;
  /** Resolves once the worker stopped or its own deadline passed; never rejects. */
  stop(): Promise<unknown>;
}

export const WAGER_TRANSACTIONS_CONSUMER_WORKER = Symbol('WagerTransactionsConsumerWorker');
export const OUTBOX_PUBLISHER_WORKER = Symbol('OutboxPublisherWorker');
export const PENDING_REFERENCES_WORKER = Symbol('PendingReferencesWorker');

/** A pass of the outbox publisher: BUSY after a full batch, so the next pass starts at once. */
export function outboxPublisherPass(
  publisher: Pick<OutboxPublisher, 'publishDue'>,
  batchSize: number,
): () => Promise<PassResult> {
  return async () => ((await publisher.publishDue()).claimed >= batchSize ? 'BUSY' : 'IDLE');
}

/**
 * A pass of the reference worker: BUSY when it examined a full batch. A pass that recorded none of
 * its due transactions throws instead, so it is never BUSY and the loop backs off. A stop of the
 * loop reaches the pass, which then ends after the candidate in progress.
 */
export function pendingReferencesPass(
  worker: RetryPendingReferences,
  batchSize: number,
): (stopRequested?: AbortSignal) => Promise<PassResult> {
  return async (stopRequested) =>
    (await worker.runOnce(stopRequested)).examined >= batchSize ? 'BUSY' : 'IDLE';
}

/** A polling loop as a worker whose stop waits at most `stopTimeoutMs` for the pass in progress. */
function loopWorker(loop: PollingLoop, stopTimeoutMs: number): BackgroundWorker {
  return { start: () => loop.start(), stop: () => loop.stop(stopTimeoutMs) };
}

/**
 * WORKERS_OPTIONS for every module: the wagering module builds the reference retry with the limit
 * and batch the worker runs it with. Tests replace the token with their own options.
 */
@Global()
@Module({
  providers: [{ provide: WORKERS_OPTIONS, useValue: DEFAULT_WORKERS_OPTIONS }],
  exports: [WORKERS_OPTIONS],
})
export class WorkersOptionsModule {}

/**
 * The three background roles every instance runs next to the HTTP API: the consumer of the wager
 * queue, the outbox publisher and the pending reference worker. They start with the application
 * and stop in beforeApplicationShutdown, while HTTP, the database and SQS are still open.
 */
@Module({
  imports: [DatabaseModule, MessagingPersistenceModule, WageringModule],
  providers: [
    {
      provide: QueueUrls,
      inject: [SQS_CLIENT],
      useFactory: (client: SQSClient) => new QueueUrls(client),
    },
    {
      provide: WAGER_TRANSACTIONS_CONSUMER_WORKER,
      inject: [
        SQS_CLIENT,
        QueueUrls,
        APPLY_WAGER_TRANSACTION,
        TRANSACTION_RUNNER,
        METRICS,
        APPLICATION_LOGGER,
        APP_CONFIG,
        WORKERS_OPTIONS,
      ],
      useFactory: (
        client: SQSClient,
        queueUrls: QueueUrls,
        apply: ApplyWagerTransaction,
        runner: TransactionRunner,
        metrics: Metrics,
        logger: ApplicationLogger,
        config: AppConfig,
        options: WorkersOptions,
      ): BackgroundWorker =>
        new SqsQueueConsumer(
          client,
          queueUrls,
          new WagerTransactionMessageHandler(apply, metrics, logger),
          metrics,
          logger,
          {
            queueName: config.sqs.wagerQueueName,
            deadLetterQueueName: config.sqs.wagerDlqName,
            // The redrive policy of the queue sits at twice this limit (redriveMaxReceiveCount).
            maxReceiveCount: config.sqs.maxReceiveCount,
            waitTimeSeconds: options.consumer.waitTimeSeconds,
            receivers: options.consumer.receivers,
            drainTimeoutMs: options.consumer.drainTimeoutMs,
            maxFailureDelayMs: options.maxFailureDelayMs,
            dependency: databaseDependency(runner),
          },
        ),
    },
    {
      provide: OUTBOX_PUBLISHER_WORKER,
      inject: [
        TRANSACTION_RUNNER,
        OUTBOX_REPOSITORY,
        SQS_CLIENT,
        QueueUrls,
        CLOCK,
        METRICS,
        APPLICATION_LOGGER,
        APP_CONFIG,
        WORKERS_OPTIONS,
      ],
      useFactory: (
        runner: TransactionRunner,
        outbox: OutboxRepository,
        client: SQSClient,
        queueUrls: QueueUrls,
        clock: Clock,
        metrics: Metrics,
        logger: ApplicationLogger,
        config: AppConfig,
        options: WorkersOptions,
      ): BackgroundWorker => {
        const { batchSize, idleDelayMs } = options.outboxPublisher;
        const publisher = new OutboxPublisher(
          runner,
          outbox,
          new SqsEventPublisher(client, queueUrls, config.sqs.eventsQueueName),
          clock,
          metrics,
          logger,
          batchSize,
        );
        const loop = new PollingLoop(
          outboxPublisherPass(publisher, batchSize),
          { name: 'outbox-publisher', idleDelayMs, maxFailureDelayMs: options.maxFailureDelayMs },
          logger,
        );
        return loopWorker(loop, options.stopTimeoutMs);
      },
    },
    {
      provide: PENDING_REFERENCES_WORKER,
      inject: [RETRY_PENDING_REFERENCES, APPLICATION_LOGGER, WORKERS_OPTIONS],
      useFactory: (
        worker: RetryPendingReferences,
        logger: ApplicationLogger,
        options: WorkersOptions,
      ): BackgroundWorker => {
        const { batchSize, idleDelayMs } = options.pendingReferences;
        const loop = new PollingLoop(
          pendingReferencesPass(worker, batchSize),
          { name: 'pending-references', idleDelayMs, maxFailureDelayMs: options.maxFailureDelayMs },
          logger,
        );
        return loopWorker(loop, options.stopTimeoutMs);
      },
    },
  ],
})
export class WorkersModule implements OnApplicationBootstrap, BeforeApplicationShutdown {
  constructor(
    @Inject(WAGER_TRANSACTIONS_CONSUMER_WORKER) private readonly consumer: BackgroundWorker,
    @Inject(OUTBOX_PUBLISHER_WORKER) private readonly outboxPublisher: BackgroundWorker,
    @Inject(PENDING_REFERENCES_WORKER) private readonly pendingReferences: BackgroundWorker,
    @Inject(WORKERS_OPTIONS) private readonly options: WorkersOptions,
    @Inject(APPLICATION_LOGGER) private readonly logger: ApplicationLogger,
  ) {}

  /** Starts the enabled workers; does not wait for them. */
  onApplicationBootstrap(): void {
    const { consumer, outboxPublisher, pendingReferences } = this.options;
    if (consumer.enabled) {
      this.consumer.start();
    }
    if (outboxPublisher.enabled) {
      this.outboxPublisher.start();
    }
    if (pendingReferences.enabled) {
      this.pendingReferences.start();
    }
    this.logger.info(
      {
        consumer: consumer.enabled,
        outboxPublisher: outboxPublisher.enabled,
        pendingReferences: pendingReferences.enabled,
      },
      'workers started',
    );
  }

  /**
   * Stops the three at the same time; HTTP, database and SQS are still open here. Nest calls this
   * hook module by module, one after another, so one owner stops them all. Stopping a worker that
   * never started does nothing.
   */
  async beforeApplicationShutdown(signal?: string): Promise<void> {
    this.logger.info({ signal }, 'workers stopping');
    await Promise.all([
      this.consumer.stop(),
      this.outboxPublisher.stop(),
      this.pendingReferences.stop(),
    ]);
    this.logger.info({ signal }, 'workers stopped');
  }
}
