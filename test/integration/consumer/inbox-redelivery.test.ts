import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  eventsOf,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
} from '../wagering-application/support.ts';
import {
  createConsumerHarness,
  expectInvariant,
  queueMessageOf,
  waitUntilEmpty,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('25.00');

// Section 13: "inbox and redelivery" and concurrency item 5 (the worker dies after the commit and
// before the ack, simulated in the process), through SqsQueueConsumer over real queues.

setDefaultTimeout(60_000);

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

describe('the wager queue consumer and the inbox', () => {
  it('applies a message sent twice under two deduplication ids once', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    try {
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      const body = JSON.stringify(message);
      const correlationId = 'correlation-redelivery-1';
      // The broker delivers both: only the inbox can tell them apart.
      const first = await queues.send(body, { groupId: wallet.id, correlationId });
      const second = await queues.send(body, { groupId: wallet.id, correlationId });

      consumer.start();
      await waitUntilEmpty(queues, 'queue');
      await pollUntil('both messages handled', async () =>
        harness.logger.withMessage('queue message handled').length === 2 ? true : undefined,
      );

      const handled = harness.logger.withMessage('queue message handled');
      expect(handled.map((line) => line.fields)).toEqual([
        expect.objectContaining({
          brokerMessageId: first,
          messageId: message.messageId,
          receiveCount: 1,
          disposition: 'ACK',
          reason: 'PROCESSED',
        }),
        expect.objectContaining({
          brokerMessageId: second,
          messageId: message.messageId,
          receiveCount: 1,
          disposition: 'ACK',
          reason: 'DUPLICATE_DELIVERY',
        }),
      ]);
      expect(handled.map((line) => line.correlationId)).toEqual([correlationId, correlationId]);
      const useCaseLines = harness.logger.withMessage('wager transaction handled');
      expect(useCaseLines.map((line) => [line.fields.outcome, line.correlationId])).toEqual([
        ['RESULT', correlationId],
        ['DUPLICATE_DELIVERY', correlationId],
      ]);

      const transactions = await transactionsOf(db, wallet.id);
      expect(transactions.map((tx) => tx.status)).toEqual(['PROCESSED']);
      const [tx] = transactions;
      const entries = (await ledgerOf(db, wallet.id)).filter((e) => e.transactionId === tx?.id);
      expect(entries.map((entry) => [entry.direction, entry.amount])).toEqual([['DEBIT', '25.00']]);
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      expect((await inboxRow(db, message.messageId))?.processedAt).not.toBeNull();
      const events = await eventsOf(db, tx?.id ?? '');
      expect(events.length).toBeGreaterThan(0);
      for (const event of events) {
        expect(event.payload.correlationId).toBe(correlationId);
        expect(event.payload.causationId).toBe(message.messageId);
      }
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, wallet.id);
    } finally {
      await consumer.stop();
      await queues.delete();
    }
  });

  it('acks a redelivery after a worker committed and died before its ack, without a second debit', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    try {
      const wallet = await newWallet(db);
      const message = wagerMessage(wallet);
      const brokerMessageId = await queues.send(JSON.stringify(message), {
        groupId: wallet.id,
        correlationId: 'correlation-crash-1',
      });

      // The worker that dies: it receives with a short visibility, commits, and never deletes.
      const [received] = await queues.receive('queue', {
        waitTimeSeconds: 1,
        visibilityTimeoutSeconds: 1,
      });
      if (received === undefined) {
        throw new Error('the message was not received');
      }
      const delivery = queueMessageOf(received);
      expect(delivery).toMatchObject({ brokerMessageId, receiveCount: 1 });
      expect(await harness.handler.handle(delivery)).toEqual({
        action: 'ACK',
        reason: 'PROCESSED',
        messageId: message.messageId,
      });
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.status)).toEqual(['PROCESSED']);

      consumer.start();
      await waitUntilEmpty(queues, 'queue');
      await pollUntil(
        'the redelivery handled',
        async () => harness.logger.withMessage('queue message handled')[0],
      );

      expect(harness.logger.withMessage('queue message handled').map((l) => l.fields)).toEqual([
        expect.objectContaining({
          brokerMessageId,
          messageId: message.messageId,
          receiveCount: 2,
          disposition: 'ACK',
          reason: 'DUPLICATE_DELIVERY',
        }),
      ]);
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      const transactions = await transactionsOf(db, wallet.id);
      expect(transactions).toHaveLength(1);
      const debits = (await ledgerOf(db, wallet.id)).filter(
        (entry) => entry.transactionId === transactions[0]?.id,
      );
      expect(debits).toHaveLength(1);
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, wallet.id);
    } finally {
      await consumer.stop();
      await queues.delete();
    }
  });
});
