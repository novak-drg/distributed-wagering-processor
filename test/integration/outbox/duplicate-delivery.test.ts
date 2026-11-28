import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  SendMessageBatchCommand,
  type SendMessageBatchRequestEntry,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import type { OutboxRepository } from '../../../src/messaging/domain/outbox-repository.ts';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsEventPublisher } from '../../../src/messaging/sqs/sqs-event-publisher.ts';
import { SystemClock } from '../../../src/platform/system-clock.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { type HeldCall, SqsProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import {
  brl,
  command,
  createHarness,
  type Harness,
  ledgerOf,
  newWallet,
  type WalletRef,
  walletState,
} from '../wagering-application/support.ts';
import { type Delivery, ReferenceEventConsumer } from './reference-consumer.ts';
import {
  connectInstance,
  expectReconciled,
  type Instance,
  outboxPublisher,
  outboxRows,
} from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('90.00', '75.00', '80.00');

// Section 11, step 5, without the broker's help, and with the events of a wallet out of order.
// Two publishers over the same outbox: the first claims the earlier bet of a wallet and its batch
// is held at the proxy, with its claim open, while the second claims the later bet and publishes
// it; the broker gets the wallet's later change first. Then the same entries are sent again under
// deduplication ids the queue has not seen, which is how a publish repeated past its 5-minute
// deduplication window looks to it. Every event is delivered twice, and a consumer that
// deduplicates by eventId and follows walletVersion applies each once and ends at the stored
// balance of each wallet.

setDefaultTimeout(30_000);

/** A publisher looks for rows at once here, and claiming them takes milliseconds. */
const HELD_TIMEOUT_MS = 10_000;
const HELD_INTERVAL_MS = 5;

let db: TestDatabase;
let queues: TestQueues;
let harness: Harness;
/** The second publisher's database pool, as another instance would have. */
let other: Instance;
/** Between the publishers and the broker, to hold a batch and read the entries sent. */
let proxy: SqsProxy;
let client: SQSClient;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createHarness(db);
  other = await connectInstance(db, 'second-publisher');
  proxy = new SqsProxy();
  client = createSqsClient(integrationConfig({ ...queues.env, SQS_ENDPOINT: proxy.url }));
});

afterAll(async () => {
  client?.destroy();
  proxy?.stop();
  await other?.close();
  await queues?.delete();
  await db?.drop();
});

/** A BET of `amount` committed by the use case with its events. */
async function bet(wallet: WalletRef, amount: string): Promise<void> {
  const outcome = await harness.useCase.execute(command(wallet, { money: brl(amount) }), {
    correlationId: `corr-${newId()}`,
  });
  expect(outcome.type === 'RESULT' ? outcome.transaction.status : outcome.type).toBe(
    WagerTransactionStatus.Processed,
  );
}

/** The real publisher, through the proxy, over this pool. */
function publisherOver(runner: MikroOrmTransactionRunner, outbox: OutboxRepository) {
  return outboxPublisher({
    runner,
    outbox,
    publisher: new SqsEventPublisher(client, new QueueUrls(client), queues.names.events),
    clock: new SystemClock(),
  }).outboxPublisher;
}

/** The entries of every SendMessageBatch to the events queue, in the order the proxy got them. */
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

describe('an event delivered twice, past the deduplication window of the queue, out of order', () => {
  it('reaches the consumer as two messages with the same eventId and body, and a consumer that deduplicates by eventId and follows walletVersion applies it once', async () => {
    const first = await newWallet(db);
    const second = await newWallet(db);

    // The first bet of the first wallet, claimed by a publisher whose batch is held at the proxy.
    await bet(first, '10.00');
    const hold = proxy.hold({
      action: 'SendMessageBatch',
      when: 'before-forward',
      queueName: queues.names.events,
    });
    let held: HeldCall | undefined;
    void hold.held.then((call) => {
      held = call;
    });
    const firstPass = publisherOver(db.runner, harness.real.outbox).publishDue();
    // Awaited below; a failure before that still settles it once the batch is released.
    firstPass.catch(() => {});
    try {
      const holder = await pollUntil('the batch of the first bet held', async () => held, {
        timeoutMs: HELD_TIMEOUT_MS,
        intervalMs: HELD_INTERVAL_MS,
      });
      // The later bet of the same wallet and a bet on the other wallet, published by a second
      // publisher while the first claim is open: the broker gets the wallet's later change first.
      await bet(first, '15.00');
      await bet(second, '20.00');
      expect(await publisherOver(other.runner, other.outbox).publishDue()).toEqual({
        claimed: 4,
        published: 4,
        failed: 0,
      });
      holder.release();
      expect(await firstPass).toEqual({ claimed: 2, published: 2, failed: 0 });
    } finally {
      hold.cancel();
      held?.release();
    }
    const rows = await outboxRows(db);
    const ids = rows.map((row) => row.id).sort();
    expect(rows.filter((row) => row.publishedAt === null)).toEqual([]);

    // The same entries again, newest first: same body, group and attributes, a deduplication id
    // not seen yet.
    const entries = entriesSent().reverse();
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

    // One effect each, in the order the changes arrived: the first wallet's later change came
    // first. Each wallet still ends at its stored balance and version, the highest walletVersion
    // seen. The opening entry, written by SQL, has no event.
    for (const wallet of [first, second]) {
      const stored = await walletState(db, wallet.id);
      const ledger = await ledgerOf(db, wallet.id);
      expect(consumer.wallets.get(wallet.id)).toEqual({
        version: stored.version,
        balance: brl(stored.balance).toJSON(),
        changes: ledger
          .slice(1)
          .map((entry) => entry.walletVersion)
          .reverse(),
      });
      await expectReconciled(db, wallet.id);
    }
  });
});
