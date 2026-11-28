import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { SqsProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { type WagerMessage, wagerMessage } from '../support/wager-messages.ts';
import {
  expectEveryWalletIntact,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
  type WalletRef,
  walletState,
} from '../wagering-application/support.ts';
import { CorrelatedLogger, createConsumerHarness, TEST_CONSUMER_OPTIONS } from './support.ts';

markSensitiveAmount('50.00', '75.00');

// SQS stops answering the consumer (every receive and every queue lookup fails, as it would while
// the broker is down) and comes back. The consumer reaches SQS through a proxy: while it fails the
// consumer stays alive, warns of each failed pass with a growing count, and handles nothing; when
// SQS answers again, the message sent while it was down is handled once.

setDefaultTimeout(60_000);

const RECEIVE_ACTIONS = ['ReceiveMessage', 'GetQueueUrl'] as const;

let db: TestDatabase;
let queues: TestQueues;
let proxy: SqsProxy;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  proxy = new SqsProxy();
});

afterAll(async () => {
  proxy?.stop();
  await queues?.delete();
  await db?.drop();
});

function setSqs(mode: 'pass' | 'fail'): void {
  for (const action of RECEIVE_ACTIONS) {
    proxy.set(action, mode);
  }
}

describe('a consumer whose SQS stops answering and comes back', () => {
  it('stays alive and warns while it is down, then handles the message sent meanwhile once', async () => {
    const harness = createConsumerHarness(db, queues);
    const logger = new CorrelatedLogger();
    const client = createSqsClient(integrationConfig({ ...queues.env, SQS_ENDPOINT: proxy.url }));
    const consumer = new SqsQueueConsumer(
      client,
      new QueueUrls(client),
      harness.handler,
      harness.metrics,
      logger,
      {
        ...TEST_CONSUMER_OPTIONS,
        // Each loop counts its own failures in a row: one loop, so the lines read as one count.
        receivers: 1,
        queueName: queues.names.queue,
        deadLetterQueueName: queues.names.dlq,
        maxReceiveCount: Number(queues.env.SQS_MAX_RECEIVE_COUNT),
      },
    );
    const wallet: WalletRef = await newWallet(db);
    const send = async (): Promise<WagerMessage> => {
      const message = wagerMessage(wallet);
      await queues.send(JSON.stringify(message), { groupId: wallet.id });
      return message;
    };
    const handled = () => logger.withMessage('queue message handled');
    const failedPasses = () => logger.withMessage('worker pass failed');

    consumer.start();
    try {
      // Healthy first: the message is applied through the proxy.
      const before = await send();
      await pollUntil('the first message handled', async () =>
        handled().length === 1 ? true : undefined,
      );
      expect(failedPasses()).toEqual([]);

      // SQS goes away: nothing is received, the passes fail and the consumer goes on trying.
      setSqs('fail');
      // A long poll already at the broker can still bring a message: send once a pass has failed.
      await pollUntil('the first failed pass', async () =>
        failedPasses().length >= 1 ? true : undefined,
      );
      const meanwhile = await send();
      await pollUntil(
        'three failed passes in a row',
        async () => (failedPasses().length >= 3 ? true : undefined),
        { timeoutMs: 30_000, intervalMs: 50 },
      );
      expect(failedPasses().map((line) => line.fields.consecutiveFailures)).toEqual(
        failedPasses().map((_, index) => index + 1),
      );
      for (const line of failedPasses()) {
        expect(line.level).toBe('warn');
        expect(line.fields).toMatchObject({
          worker: 'queue-consumer',
          queue: queues.names.queue,
        });
      }
      expect(handled()).toHaveLength(1);
      expect(await inboxRow(db, meanwhile.messageId)).toBeUndefined();
      expect(await transactionsOf(db, wallet.id)).toHaveLength(1);
      expect(await queues.counts('queue')).toEqual({ visible: 1, notVisible: 0 });

      // SQS comes back: the message that waited is handled, once.
      setSqs('pass');
      await pollUntil('the message sent meanwhile handled', async () =>
        handled().length === 2 ? true : undefined,
      );
      const settled = failedPasses().length;
      await consumer.stop();

      expect(failedPasses()).toHaveLength(settled);
      expect(handled().map((line) => line.fields.disposition)).toEqual(['ACK', 'ACK']);
      expect(
        (await transactionsOf(db, wallet.id)).map((tx) => [tx.idempotencyKey, tx.status]),
      ).toEqual([
        [before.data.idempotencyKey, 'PROCESSED'],
        [meanwhile.data.idempotencyKey, 'PROCESSED'],
      ]);
      expect((await inboxRow(db, meanwhile.messageId))?.processedAt).not.toBeNull();
      expect((await walletState(db, wallet.id)).balance).toBe('50.00');
      expect(await ledgerOf(db, wallet.id)).toHaveLength(3);
      expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      expect(
        harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
      ).toBe(0);
      expect(await expectEveryWalletIntact(db)).toBe(1);
      expect(proxy.callsOf('ReceiveMessage').length).toBeGreaterThan(failedPasses().length);
    } finally {
      await consumer.stop();
      client.destroy();
    }
  });
});
