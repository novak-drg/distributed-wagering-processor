import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  SendMessageBatchCommand,
  type SendMessageBatchRequestEntry,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsEventPublisher } from '../../../src/messaging/sqs/sqs-event-publisher.ts';
import { SystemClock } from '../../../src/platform/system-clock.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { SqsProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import {
  brl,
  command,
  createHarness,
  type Harness,
  ledgerOf,
  newWallet,
  walletState,
} from '../wagering-application/support.ts';
import { type Delivery, ReferenceEventConsumer } from './reference-consumer.ts';
import { expectReconciled, outboxPublisher, outboxRows, publishAll } from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('90.00', '75.00', '80.00');

// Section 11, step 5, without the broker's help. The queue drops a copy sent again only within its
// 5-minute deduplication window; past it, a publish repeated after a lost commit reaches the
// consumer as a second message. The real publisher publishes the events; then the same entries, as
// it sent them, are sent again under deduplication ids the queue has not seen, which is how a
// repeat past the window looks to the queue. Both copies of every event are delivered, and a
// consumer that deduplicates by eventId applies each one once.

setDefaultTimeout(30_000);

let db: TestDatabase;
let queues: TestQueues;
let harness: Harness;
/** Between the publisher and the broker, to read the entries it sent. */
let proxy: SqsProxy;
let client: SQSClient;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createHarness(db);
  proxy = new SqsProxy();
  client = createSqsClient(integrationConfig({ ...queues.env, SQS_ENDPOINT: proxy.url }));
});

afterAll(async () => {
  client?.destroy();
  proxy?.stop();
  await queues?.delete();
  await db?.drop();
});

/** The entries of every SendMessageBatch to the events queue, as the publisher sent them. */
function entriesSent(): SendMessageBatchRequestEntry[] {
  return proxy
    .callsOf('SendMessageBatch')
    .filter((call) => String(call.input.QueueUrl).endsWith(`/${queues.names.events}`))
    .flatMap((call) => {
      const { Entries } = call.input;
      // The JSON protocol names the fields of an entry as the SDK does.
      return Array.isArray(Entries) ? (Entries as SendMessageBatchRequestEntry[]) : [];
    });
}

describe('an event delivered twice, past the deduplication window of the queue', () => {
  it('reaches the consumer as two messages with the same eventId and body, and a consumer that deduplicates by eventId applies it once', async () => {
    // Three bets on two wallets, committed with their events, published by the real publisher.
    const first = await newWallet(db);
    const second = await newWallet(db);
    for (const [wallet, amount] of [
      [first, '10.00'],
      [first, '15.00'],
      [second, '20.00'],
    ] as const) {
      const outcome = await harness.useCase.execute(command(wallet, { money: brl(amount) }), {
        correlationId: `corr-${newId()}`,
      });
      expect(outcome.type === 'RESULT' ? outcome.transaction.status : outcome.type).toBe(
        WagerTransactionStatus.Processed,
      );
    }
    const publisher = outboxPublisher({
      runner: db.runner,
      outbox: harness.real.outbox,
      publisher: new SqsEventPublisher(client, new QueueUrls(client), queues.names.events),
      clock: new SystemClock(),
    });
    expect(await publishAll(publisher.outboxPublisher)).toEqual([
      { claimed: 6, published: 6, failed: 0 },
    ]);
    const rows = await outboxRows(db);
    const ids = rows.map((row) => row.id).sort();
    expect(rows.filter((row) => row.publishedAt === null)).toEqual([]);

    // The same entries again: same body, group and attributes, a deduplication id not seen yet.
    const entries = entriesSent();
    expect(entries.map((entry) => entry.MessageDeduplicationId).sort()).toEqual(ids);
    const again = await queues.client.send(
      new SendMessageBatchCommand({
        QueueUrl: queues.urls.events,
        Entries: entries.map((entry) => ({
          ...entry,
          MessageDeduplicationId: `${entry.MessageDeduplicationId}-past-the-window`,
        })),
      }),
    );
    expect({ sent: again.Successful?.length, failed: again.Failed ?? [] }).toEqual({
      sent: entries.length,
      failed: [],
    });
    // The queue kept both copies of every event.
    expect(await queues.counts('events')).toEqual({ visible: 2 * ids.length, notVisible: 0 });

    const consumer = new ReferenceEventConsumer(queues);
    await consumer.drain();

    // Each event came twice, as two messages of the broker with the same body: first applied, then
    // recognised as a duplicate.
    const byEvent = new Map<string, Delivery[]>();
    for (const delivery of consumer.deliveries) {
      byEvent.set(delivery.eventId, [...(byEvent.get(delivery.eventId) ?? []), delivery]);
    }
    expect([...byEvent.keys()].sort()).toEqual(ids);
    const payloads = new Map(rows.map((row) => [row.id, row.payload]));
    for (const [eventId, deliveries] of byEvent) {
      expect(deliveries.map((delivery) => delivery.handling)).toEqual(['APPLIED', 'DUPLICATE']);
      expect(new Set(deliveries.map((delivery) => delivery.brokerMessageId)).size).toBe(2);
      expect(new Set(deliveries.map((delivery) => delivery.body)).size).toBe(1);
      expect(JSON.parse(deliveries[0]?.body ?? '{}')).toEqual(payloads.get(eventId));
    }

    // One effect each: every balance change of the ledger applied once, and each wallet's balance
    // and version as stored. The opening entry, written by SQL, has no event.
    for (const wallet of [first, second]) {
      const stored = await walletState(db, wallet.id);
      const ledger = await ledgerOf(db, wallet.id);
      expect(consumer.wallets.get(wallet.id)).toEqual({
        version: stored.version,
        balance: brl(stored.balance).toJSON(),
        changes: ledger.slice(1).map((entry) => entry.walletVersion),
      });
      await expectReconciled(db, wallet.id);
    }
  });
});
