import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { SqsProxy } from '../support/proxies.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  expectEveryWalletIntact,
  newWallet,
  transactionsOf,
} from '../wagering-application/support.ts';
import { CorrelatedLogger, createConsumerHarness, TEST_CONSUMER_OPTIONS } from './support.ts';

// stop() while SQS stops answering: the consumer reaches SQS through a proxy on which
// DeleteMessage and ChangeMessageVisibility never answer. The delete of the message being acked
// hangs, the drain timeout passes, and the releases it starts hang too; stop() still resolves a
// moment after the drain timeout instead of waiting out the 10 s deadline of each call.

setDefaultTimeout(60_000);

const DRAIN_TIMEOUT_MS = 1_000;
/** The drain timeout, the short grace of its releases, and room for a slow machine. */
const STOP_BOUND_MS = DRAIN_TIMEOUT_MS + 1_000 + 1_500;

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

describe('stopping the consumer while SQS hangs', () => {
  it('resolves soon after the drain timeout and says it did not finish in time', async () => {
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
        queueName: queues.names.queue,
        deadLetterQueueName: queues.names.dlq,
        maxReceiveCount: 5,
        drainTimeoutMs: DRAIN_TIMEOUT_MS,
      },
    );
    const wallet = await newWallet(db);
    for (let index = 0; index < 3; index += 1) {
      await queues.send(JSON.stringify(wagerMessage(wallet)), { groupId: wallet.id });
    }
    proxy.set('DeleteMessage', 'hang');
    proxy.set('ChangeMessageVisibility', 'hang');

    consumer.start();
    try {
      await pollUntil('the delete of the first message sent', async () =>
        proxy.callsOf('DeleteMessage').length >= 1 ? true : undefined,
      );

      const startedAt = performance.now();
      await consumer.stop();
      const tookMs = performance.now() - startedAt;

      expect(tookMs).toBeGreaterThanOrEqual(DRAIN_TIMEOUT_MS - 50);
      expect(tookMs).toBeLessThan(STOP_BOUND_MS);
      expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
        {
          worker: 'queue-consumer',
          queue: queues.names.queue,
          finishedInTime: false,
          released: 2,
          unfinished: 1,
        },
      ]);
      // The delete and the three releases (the message given up and the two behind it) were cut
      // short; each left a warning with the operation, never the error message.
      const failed = logger.withMessage('queue call failed');
      expect(failed.map((line) => line.fields.operation).sort()).toEqual([
        'ChangeMessageVisibility',
        'ChangeMessageVisibility',
        'ChangeMessageVisibility',
        'DeleteMessage',
      ]);
      expect(proxy.callsOf('ChangeMessageVisibility').length).toBeGreaterThanOrEqual(1);
      // The first message was applied before its delete hung; the others were never handled.
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.status)).toEqual(['PROCESSED']);
      expect(await expectEveryWalletIntact(db)).toBe(1);
    } finally {
      await consumer.stop();
      client.destroy();
    }
  });
});
