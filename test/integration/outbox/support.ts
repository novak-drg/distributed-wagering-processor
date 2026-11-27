import 'reflect-metadata';
import { expect } from 'bun:test';
import { DeleteMessageBatchCommand, type Message, type SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import type { EventPublisher } from '../../../src/messaging/application/event-publisher.ts';
import {
  OutboxPublisher,
  type OutboxPublishReport,
} from '../../../src/messaging/application/outbox-publisher.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsEventPublisher } from '../../../src/messaging/sqs/sqs-event-publisher.ts';
import { InMemoryMetrics } from '../../../src/platform/in-memory-metrics.ts';
import type { Clock } from '../../../src/shared/clock.ts';
import { ReconcileWalletUseCase } from '../../../src/wallet/application/reconcile-wallet.use-case.ts';
import { MikroOrmLedgerReader } from '../../../src/wallet/infrastructure/persistence/mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import type { TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import type { TestQueues } from '../support/queues.ts';
import { CapturingLogger, expectWalletIntact } from '../wagering-application/support.ts';

// The outbox publisher built from the real repository and the real SQS publisher, as one instance
// of the service would run it, plus readers of the outbox rows and of the events queue.

/** Rows per pass: one SendMessageBatch. */
export const BATCH_SIZE = 10;

/** A database client of its own, as a second instance of the service would have. */
export interface Instance {
  readonly orm: MikroORM;
  readonly runner: MikroOrmTransactionRunner;
  readonly outbox: MikroOrmOutboxRepository;
  close(): Promise<void>;
}

export async function connectInstance(db: TestDatabase, name: string): Promise<Instance> {
  const orm = await MikroORM.init({ ...buildMikroOrmOptions(db.config), contextName: name });
  const runner = new MikroOrmTransactionRunner(orm);
  return {
    orm,
    runner,
    outbox: new MikroOrmOutboxRepository(runner),
    close: () => orm.close(true),
  };
}

/** An SQS client of its own and the real event publisher over the given queue. */
export function sqsPublisher(
  queues: TestQueues,
  queueName = queues.names.events,
): { client: SQSClient; urls: QueueUrls; publisher: SqsEventPublisher } {
  const client = createSqsClient(integrationConfig(queues.env));
  const urls = new QueueUrls(client);
  return { client, urls, publisher: new SqsEventPublisher(client, urls, queueName) };
}

export interface PublisherParts {
  readonly runner: MikroOrmTransactionRunner;
  readonly outbox: OutboxRepository;
  readonly publisher: EventPublisher;
  readonly clock: Clock;
}

export interface BuiltPublisher {
  readonly outboxPublisher: OutboxPublisher;
  readonly metrics: InMemoryMetrics;
  readonly logger: CapturingLogger;
}

export function outboxPublisher(parts: PublisherParts): BuiltPublisher {
  const metrics = new InMemoryMetrics();
  const logger = new CapturingLogger();
  return {
    outboxPublisher: new OutboxPublisher(
      parts.runner,
      parts.outbox,
      parts.publisher,
      parts.clock,
      metrics,
      logger,
      BATCH_SIZE,
    ),
    metrics,
    logger,
  };
}

/** Passes until one claims nothing; the reports of the passes that claimed something. */
export async function publishAll(publisher: OutboxPublisher): Promise<OutboxPublishReport[]> {
  const reports: OutboxPublishReport[] = [];
  for (;;) {
    const report = await publisher.publishDue();
    if (report.claimed === 0) {
      return reports;
    }
    reports.push(report);
  }
}

// ---- the outbox ----------------------------------------------------------------------------

/** An event envelope as JSON: the outbox payload, and the body of a message on the events queue. */
export type EventBody = Record<string, unknown> & {
  eventId: string;
  data: Record<string, unknown>;
};

export interface OutboxRow {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: EventBody;
  occurredAt: string;
  attempts: number;
  nextAttemptAt: string | null;
  publishedAt: string | null;
}

interface OutboxColumns {
  id: string;
  aggregate_id: string;
  event_type: string;
  payload: OutboxRow['payload'] | string;
  occurred_at: string;
  attempts: number;
  next_attempt_at: string | null;
  published_at: string | null;
}

const isoOf = (value: string | null) => (value === null ? null : new Date(value).toISOString());

/** Every outbox row, in the order the publisher claims them. */
export async function outboxRows(db: TestDatabase): Promise<OutboxRow[]> {
  const rows = await db.sql<OutboxColumns>(
    `SELECT id, aggregate_id, event_type, payload, attempts,
            to_json(occurred_at) #>> '{}' AS occurred_at,
            to_json(next_attempt_at) #>> '{}' AS next_attempt_at,
            to_json(published_at) #>> '{}' AS published_at
       FROM outbox_messages ORDER BY occurred_at, id`,
  );
  return rows.map((row) => ({
    id: row.id,
    aggregateId: row.aggregate_id,
    eventType: row.event_type,
    payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
    occurredAt: isoOf(row.occurred_at) ?? '',
    attempts: row.attempts,
    nextAttemptAt: isoOf(row.next_attempt_at),
    publishedAt: isoOf(row.published_at),
  }));
}

/** Marks every pending row published, so a test starts with nothing due. */
export async function settleOutbox(db: TestDatabase): Promise<void> {
  await db.sql(
    'UPDATE outbox_messages SET published_at = now(), next_attempt_at = NULL WHERE published_at IS NULL',
  );
}

// ---- the events queue ----------------------------------------------------------------------

export interface ReceivedEvent {
  readonly groupId: string | undefined;
  readonly deduplicationId: string | undefined;
  readonly eventType: string | undefined;
  readonly correlationId: string | undefined;
  readonly rawBody: string;
  readonly body: EventBody;
}

function eventOf(message: Message): ReceivedEvent {
  const rawBody = message.Body ?? '';
  return {
    groupId: message.Attributes?.MessageGroupId,
    deduplicationId: message.Attributes?.MessageDeduplicationId,
    eventType: message.MessageAttributes?.eventType?.StringValue,
    correlationId: message.MessageAttributes?.correlationId?.StringValue,
    rawBody,
    body: JSON.parse(rawBody),
  };
}

/**
 * Receives and deletes until the events queue holds nothing, visible or in flight. Deleting each
 * batch frees its FIFO groups for the next receive. Returns the events in the order received.
 */
export async function drainEvents(queues: TestQueues): Promise<ReceivedEvent[]> {
  const events: ReceivedEvent[] = [];
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const messages = await queues.receive('events', { maxMessages: 10 });
    if (messages.length > 0) {
      events.push(...messages.map(eventOf));
      const { Failed } = await queues.client.send(
        new DeleteMessageBatchCommand({
          QueueUrl: queues.urls.events,
          Entries: messages.map((message, index) => ({
            Id: String(index),
            ReceiptHandle: message.ReceiptHandle,
          })),
        }),
      );
      expect(Failed ?? []).toEqual([]);
      continue;
    }
    const counts = await queues.counts('events');
    if (counts.visible === 0 && counts.notVisible === 0) {
      return events;
    }
  }
  throw new Error('the events queue was not drained in 20 s');
}

/**
 * The events of one group in the order received, by event id. FIFO keeps the send order inside a
 * group, so this is the order the publisher sent them.
 */
export function idsByGroup(events: readonly ReceivedEvent[]): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const event of events) {
    const key = event.groupId ?? '';
    groups.set(key, [...(groups.get(key) ?? []), event.body.eventId]);
  }
  return groups;
}

// ---- invariant -----------------------------------------------------------------------------

/** Balance equals the ledger, by SQL and by the reconciliation use case. */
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
