import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { QueueMessageHandler } from '../../../src/messaging/application/queue-message.ts';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { SqsProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import { newWallet, transactionsOf } from '../wagering-application/support.ts';
import {
  attributesOf,
  createConsumerHarness,
  expectInvariant,
  receiveAll,
  TEST_CONSUMER_OPTIONS,
  waitUntilEmpty,
} from './support.ts';

// A message that must go to the dead-letter queue while the dead-letter send keeps failing: the
// consumer reaches SQS through a proxy that fails every SendMessage. The message backs off as a
// retry instead of coming back at once, the message behind it in its group waits without being
// received, and once the send works again the first goes to the DLQ with its reason and the
// second is applied. Progress is followed through the proxy, the logs and the queues.

setDefaultTimeout(60_000);

const POISON = '{"messageId": "poison", "type": not json';
markSensitiveText(POISON);

let db: TestDatabase;
let queues: TestQueues;
let proxy: SqsProxy;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues({ maxReceiveCount: 10 });
  proxy = new SqsProxy();
});

afterAll(async () => {
  proxy?.stop();
  await queues?.delete();
  await db?.drop();
});

describe('a dead letter that cannot be sent', () => {
  it('backs the message off, keeps the group in order, and sends it once SQS accepts it again', async () => {
    const harness = createConsumerHarness(db, queues);
    const handled: { brokerMessageId: string; receiveCount: number }[] = [];
    const handler: QueueMessageHandler = {
      handle: async (message) => {
        handled.push({
          brokerMessageId: message.brokerMessageId,
          receiveCount: message.receiveCount,
        });
        return harness.handler.handle(message);
      },
    };
    const client = createSqsClient(integrationConfig({ ...queues.env, SQS_ENDPOINT: proxy.url }));
    const consumer = new SqsQueueConsumer(
      client,
      new QueueUrls(client),
      handler,
      harness.metrics,
      harness.logger,
      {
        ...TEST_CONSUMER_OPTIONS,
        queueName: queues.names.queue,
        deadLetterQueueName: queues.names.dlq,
        maxReceiveCount: 10,
      },
    );
    const wallet = await newWallet(db);
    const healthy = wagerMessage(wallet);
    proxy.set('SendMessage', 'fail');
    const poisonId = await queues.send(POISON, {
      groupId: wallet.id,
      correlationId: 'correlation-poison',
    });
    const healthyId = await queues.send(JSON.stringify(healthy), { groupId: wallet.id });
    const handlingsOf = (brokerMessageId: string) =>
      handled.filter((handling) => handling.brokerMessageId === brokerMessageId);

    consumer.start();
    try {
      // The retry is counted before its visibility change is sent, so the wait is on the calls.
      const backoffs = await pollUntil('two backoffs of the poison message', async () => {
        const seconds = proxy
          .callsOf('ChangeMessageVisibility')
          .map((call) => Number(call.input.VisibilityTimeout))
          .filter((value) => value > 0);
        return seconds.length >= 2 ? seconds : undefined;
      });

      // Each failed send backed the message off by its receive count: 1 s, then 2 s.
      expect(backoffs.slice(0, 2)).toEqual([1, 2]);
      expect(
        harness.counter('queue_message_retries_total', { reason: 'DEAD_LETTER_SEND_FAILED' }),
      ).toBeGreaterThanOrEqual(2);
      expect(
        handlingsOf(poisonId)
          .map((handling) => handling.receiveCount)
          .slice(0, 2),
      ).toEqual([1, 2]);
      // The message behind it was never handed out while the first was in flight or backing off.
      expect(handlingsOf(healthyId)).toEqual([]);
      expect(await transactionsOf(db, wallet.id)).toEqual([]);
      const failures = harness.logger.withMessage('queue call failed');
      expect(failures.length).toBeGreaterThanOrEqual(2);
      for (const line of failures) {
        expect(line.fields).toMatchObject({ operation: 'SendMessage', brokerMessageId: poisonId });
      }

      proxy.set('SendMessage', 'pass');
      const [copy] = await receiveAll(queues, 'dlq', 1);
      await pollUntil('the healthy message applied', async () => {
        const transactions = await transactionsOf(db, wallet.id);
        return transactions.length === 1 ? true : undefined;
      });
      await waitUntilEmpty(queues, 'queue');

      expect(copy?.Body).toBe(POISON);
      expect(attributesOf(copy ?? {})).toMatchObject({
        deadLetterReason: 'INVALID_MESSAGE',
        deadLetterDetail: 'body: is not valid JSON',
        sourceMessageId: poisonId,
        correlationId: 'correlation-poison',
      });
      // The group kept its order: every handling of the poison message came before the first, and
      // only, handling of the message behind it.
      const order = handled.map((handling) => (handling.brokerMessageId === poisonId ? 'P' : 'H'));
      expect(order.at(-1)).toBe('H');
      expect(order.filter((label) => label === 'H')).toHaveLength(1);
      expect(order.length).toBeGreaterThanOrEqual(4);
      expect(
        harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
      ).toBe(1);
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.status)).toEqual(['PROCESSED']);
      await expectInvariant(db, harness, wallet.id);
    } finally {
      await consumer.stop();
      client.destroy();
    }
  });
});
