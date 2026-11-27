import { afterAll, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { SendMessageBatchCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { SqsEventPublisher } from '../../../src/messaging/sqs/sqs-event-publisher.ts';
import { seriesKey } from '../../../src/platform/in-memory-metrics.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import {
  brl,
  command,
  createHarness,
  FixedClock,
  type Harness,
  newWallet,
} from '../wagering-application/support.ts';
import {
  drainEvents,
  expectReconciled,
  idsByGroup,
  type OutboxRow,
  outboxPublisher,
  outboxRows,
  settleOutbox,
  sqsPublisher,
} from './support.ts';

// OutboxPublisher over the real outbox repository and the real SQS publisher: the events the apply
// use case committed reach the events queue with their group, deduplication id, attributes and
// body; refused entries and failed calls schedule a retry with backoff.

setDefaultTimeout(30_000);

let db: TestDatabase;
let queues: TestQueues;
let harness: Harness;
const clients: SQSClient[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createHarness(db);
});

afterAll(async () => {
  for (const client of clients) {
    client.destroy();
  }
  await queues?.delete();
  await db?.drop();
});

beforeEach(async () => {
  await settleOutbox(db);
  expect(await drainEvents(queues)).toEqual([]);
});

/** A publisher instant one minute ahead, so every committed row is due and the lag is positive. */
function publishClock(): FixedClock {
  return new FixedClock(new Date(Date.now() + 60_000));
}

function realSqs(queueName?: string) {
  const sqs = sqsPublisher(queues, queueName);
  clients.push(sqs.client);
  return sqs;
}

async function apply(...args: Parameters<typeof command>): Promise<WagerTransaction> {
  const outcome = await harness.useCase.execute(command(...args), {
    correlationId: `corr-${newId()}`,
  });
  if (outcome.type !== 'RESULT') {
    throw new Error(`expected a RESULT, got ${outcome.type}`);
  }
  return outcome.transaction;
}

async function pendingRows(): Promise<OutboxRow[]> {
  return (await outboxRows(db)).filter((row) => row.publishedAt === null);
}

async function rowsById(ids: readonly string[]): Promise<Map<string, OutboxRow>> {
  const wanted = new Set(ids);
  return new Map(
    (await outboxRows(db)).filter((row) => wanted.has(row.id)).map((row) => [row.id, row]),
  );
}

/**
 * A client that sends every SendMessageBatch entry whose Id is in `broken` without a
 * MessageGroupId: the broker then refuses that entry alone and accepts the others.
 */
function withoutGroupFor(real: SQSClient, broken: Set<string>): SQSClient {
  return {
    send: (request: unknown, options?: unknown) => {
      if (request instanceof SendMessageBatchCommand) {
        const Entries = request.input.Entries?.map((entry) =>
          broken.has(entry.Id ?? '') ? { ...entry, MessageGroupId: undefined } : entry,
        );
        return real.send(
          new SendMessageBatchCommand({ ...request.input, Entries }),
          options as never,
        );
      }
      return real.send(request as never, options as never);
    },
  } as unknown as SQSClient;
}

describe('OutboxPublisher with SQS', () => {
  it('publishes committed events with the wallet as group, the event id as deduplication id, type and correlationId attributes, and the outbox payload as body', async () => {
    const walletA = await newWallet(db, '100.00');
    const walletB = await newWallet(db, '10.00');
    const bet = await apply(walletA);
    const win = await apply(walletA, {
      kind: WagerTransactionKind.Win,
      money: brl('10.00'),
      referenceExternalTransactionId: bet.externalTransactionId,
    });
    const rejected = await apply(walletB, { money: brl('50.00') });
    const pending = await apply(walletB, {
      kind: WagerTransactionKind.Refund,
      money: brl('5.00'),
      referenceExternalTransactionId: `ext-missing-${newId()}`,
    });
    expect([bet.status, win.status, rejected.status, pending.status]).toEqual([
      WagerTransactionStatus.Processed,
      WagerTransactionStatus.Processed,
      WagerTransactionStatus.Rejected,
      WagerTransactionStatus.PendingReference,
    ]);
    const before = await pendingRows();
    expect(before).toHaveLength(6);

    const clock = publishClock();
    const at = clock.now();
    const { publisher } = realSqs();
    const built = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher,
      clock,
    });
    const report = await built.outboxPublisher.publishDue();

    expect(report).toEqual({ claimed: 6, published: 6, failed: 0 });
    const after = await rowsById(before.map((row) => row.id));
    for (const row of before) {
      expect(after.get(row.id)).toMatchObject({
        attempts: 0,
        nextAttemptAt: null,
        publishedAt: at.toISOString(),
      });
    }

    const events = await drainEvents(queues);
    expect(events).toHaveLength(6);
    const byId = new Map(events.map((event) => [event.body.eventId, event]));
    expect(byId.size).toBe(6);
    for (const row of before) {
      const event = byId.get(row.id);
      expect(event?.deduplicationId).toBe(row.id);
      expect(event?.groupId).toBe(row.payload.data.walletId as string);
      expect(event?.eventType).toBe(row.eventType);
      expect(event?.correlationId).toBe(row.payload.correlationId as string);
      expect(event?.body).toStrictEqual(row.payload);
    }
    // Inside a wallet's group, the events arrive in the order they were committed.
    const groups = idsByGroup(events);
    for (const wallet of [walletA, walletB]) {
      expect(groups.get(wallet.id)).toEqual(
        before.filter((row) => row.payload.data.walletId === wallet.id).map((row) => row.id),
      );
    }
    expect(before.map((row) => row.eventType).sort()).toEqual([
      'WagerTransactionPendingReference',
      'WagerTransactionProcessed',
      'WagerTransactionProcessed',
      'WagerTransactionRejected',
      'WalletBalanceChanged',
      'WalletBalanceChanged',
    ]);

    const { counters, histograms } = built.metrics.snapshot();
    expect(counters).toEqual({
      [seriesKey('outbox_events_published_total', { event_type: 'WagerTransactionProcessed' })]: 2,
      [seriesKey('outbox_events_published_total', { event_type: 'WalletBalanceChanged' })]: 2,
      [seriesKey('outbox_events_published_total', { event_type: 'WagerTransactionRejected' })]: 1,
      [seriesKey('outbox_events_published_total', {
        event_type: 'WagerTransactionPendingReference',
      })]: 1,
    });
    expect(histograms.outbox_publish_lag_seconds).toEqual(
      before.map((row) => (at.getTime() - Date.parse(row.occurredAt)) / 1000),
    );
    // One line, with counts only: no player, amount, balance or payload.
    expect(built.logger.lines).toEqual([
      {
        level: 'debug',
        message: 'outbox batch published',
        fields: { claimed: 6, published: 6, failed: 0, durationMs: expect.any(Number) },
      },
    ]);
    await expectReconciled(db, walletA.id);
    await expectReconciled(db, walletB.id);
  });

  it('schedules a retry for the entry the broker refused, publishes the others, and publishes it once due', async () => {
    const wallet = await newWallet(db);
    await apply(wallet);
    const before = await pendingRows();
    expect(before.map((row) => row.eventType)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    const [processed, balanceChanged] = before as [OutboxRow, OutboxRow];
    const broken = new Set([balanceChanged.id]);
    const sqs = realSqs();
    const client = withoutGroupFor(sqs.client, broken);
    const clock = publishClock();
    const at = clock.now();
    const built = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: new SqsEventPublisher(client, sqs.urls, queues.names.events),
      clock,
    });

    expect(await built.outboxPublisher.publishDue()).toEqual({
      claimed: 2,
      published: 1,
      failed: 1,
    });

    const retryAt = new Date(at.getTime() + 1_000).toISOString();
    let rows = await rowsById([processed.id, balanceChanged.id]);
    expect(rows.get(processed.id)).toMatchObject({ attempts: 0, publishedAt: at.toISOString() });
    expect(rows.get(balanceChanged.id)).toMatchObject({
      attempts: 1,
      nextAttemptAt: retryAt,
      publishedAt: null,
    });
    expect((await drainEvents(queues)).map((event) => event.body.eventId)).toEqual([processed.id]);
    expect(built.metrics.snapshot().counters).toMatchObject({
      [seriesKey('outbox_publish_retries_total', { reason: 'MissingParameter' })]: 1,
    });
    expect(
      built.logger.lines.filter((line) => line.message === 'outbox event publish failed'),
    ).toEqual([
      {
        level: 'warn',
        message: 'outbox event publish failed',
        fields: {
          eventId: balanceChanged.id,
          eventType: 'WalletBalanceChanged',
          aggregateId: balanceChanged.aggregateId,
          correlationId: balanceChanged.payload.correlationId,
          walletId: wallet.id,
          attempts: 1,
          nextAttemptAt: retryAt,
          reason: 'MissingParameter',
        },
      },
    ]);

    // Not due before its backoff ends.
    expect(await built.outboxPublisher.publishDue()).toEqual({
      claimed: 0,
      published: 0,
      failed: 0,
    });
    broken.clear();
    clock.set(new Date(at.getTime() + 1_000));
    expect(await built.outboxPublisher.publishDue()).toEqual({
      claimed: 1,
      published: 1,
      failed: 0,
    });

    rows = await rowsById([balanceChanged.id]);
    expect(rows.get(balanceChanged.id)).toMatchObject({ attempts: 1, publishedAt: retryAt });
    const [event] = await drainEvents(queues);
    expect(event?.body).toStrictEqual(balanceChanged.payload);
    expect(event?.groupId).toBe(wallet.id);
    await expectReconciled(db, wallet.id);
  });

  it('schedules a retry for every claimed row when the queue is gone, with backoff on each failure', async () => {
    const doomed = await createTestQueues();
    const sqs = realSqs(doomed.names.events);
    // The URL is known before the queue goes away, so the send itself fails.
    await sqs.urls.urlOf(doomed.names.events);
    await doomed.delete();
    const wallet = await newWallet(db);
    await apply(wallet);
    const before = await pendingRows();
    expect(before).toHaveLength(2);
    const clock = publishClock();
    const at = clock.now();
    const built = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: sqs.publisher,
      clock,
    });

    expect(await built.outboxPublisher.publishDue()).toEqual({
      claimed: 2,
      published: 0,
      failed: 2,
    });

    const ids = before.map((row) => row.id);
    let rows = await rowsById(ids);
    for (const id of ids) {
      expect(rows.get(id)).toMatchObject({
        attempts: 1,
        nextAttemptAt: new Date(at.getTime() + 1_000).toISOString(),
        publishedAt: null,
      });
    }
    expect(built.metrics.snapshot().counters).toEqual({
      [seriesKey('outbox_publish_retries_total', { reason: 'QueueDoesNotExist' })]: 2,
    });
    const warnings = built.logger.lines.filter((line) => line.level === 'warn');
    expect(
      warnings.map((line) => [line.fields.eventId, line.fields.attempts, line.fields.reason]),
    ).toEqual(ids.map((id) => [id, 1, 'QueueDoesNotExist']));
    // The ids of each event, never its player, amounts, balances or payload.
    const [processedRow] = before.filter((row) => row.eventType === 'WagerTransactionProcessed');
    expect(warnings.find((line) => line.fields.eventId === processedRow?.id)?.fields).toMatchObject(
      {
        correlationId: processedRow?.payload.correlationId,
        walletId: wallet.id,
        providerId: processedRow?.payload.data.providerId,
      },
    );
    const logged = JSON.stringify(built.logger.lines);
    expect(logged).not.toContain(wallet.playerId);
    for (const row of before) {
      expect(logged).not.toContain(JSON.stringify(row.payload.data));
    }
    expect(logged).not.toMatch(/"(playerId|money|amount|balance|balanceBefore|balanceAfter)"/);

    // A new instance does not know the URL: the lookup fails, and the second backoff step is 2 s.
    const fresh = realSqs(doomed.names.events);
    const second = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: fresh.publisher,
      clock,
    });
    clock.set(new Date(at.getTime() + 1_000));
    expect(await second.outboxPublisher.publishDue()).toEqual({
      claimed: 2,
      published: 0,
      failed: 2,
    });
    rows = await rowsById(ids);
    for (const id of ids) {
      expect(rows.get(id)).toMatchObject({
        attempts: 2,
        nextAttemptAt: new Date(at.getTime() + 3_000).toISOString(),
        publishedAt: null,
      });
    }

    // Back on a queue that exists, the same rows are published, attempts kept.
    const healthy = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: realSqs().publisher,
      clock,
    });
    clock.set(new Date(at.getTime() + 3_000));
    expect(await healthy.outboxPublisher.publishDue()).toEqual({
      claimed: 2,
      published: 2,
      failed: 0,
    });
    rows = await rowsById(ids);
    for (const id of ids) {
      expect(rows.get(id)).toMatchObject({ attempts: 2, nextAttemptAt: null });
      expect(rows.get(id)?.publishedAt).not.toBeNull();
    }
    expect((await drainEvents(queues)).map((event) => event.body.eventId)).toEqual(ids);
    await expectReconciled(db, wallet.id);
  });

  it('publishes an event whose text holds U+FFFE and U+FFFF, and the body reads back the same', async () => {
    const wallet = await newWallet(db);
    const roundId = 'round-\u{FFFF}-\u{FFFE}';
    await apply(wallet, { roundId, gameId: 'game-\u{FFFF}' });
    const before = await pendingRows();
    expect(before).toHaveLength(2);
    expect(before.map((row) => row.payload.data.roundId)).toEqual([roundId, undefined]);
    const built = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: realSqs().publisher,
      clock: publishClock(),
    });

    expect(await built.outboxPublisher.publishDue()).toEqual({
      claimed: 2,
      published: 2,
      failed: 0,
    });

    const events = await drainEvents(queues);
    expect(events.map((event) => event.body.eventId)).toEqual(before.map((row) => row.id));
    for (const [index, row] of before.entries()) {
      expect(events[index]?.rawBody).not.toMatch(/[\u{FFFE}\u{FFFF}]/u);
      expect(events[index]?.body).toStrictEqual(row.payload);
    }
    expect(events[0]?.body.data.roundId).toBe(roundId);
    await expectReconciled(db, wallet.id);
  });
});
