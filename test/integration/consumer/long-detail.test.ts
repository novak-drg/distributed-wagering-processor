import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { DEAD_LETTER_DETAIL_MAX_LENGTH } from '../../../src/messaging/application/queue-message.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import { newWallet } from '../wagering-application/support.ts';
import { attributesOf, createConsumerHarness, receiveAll, waitUntilEmpty } from './support.ts';

// An envelope with 20 000 fields it does not allow: one problem each. The detail of its dead
// letter lists the first ones and counts the rest, so neither the log line of the message nor the
// deadLetterDetail attribute grows with what the producer sent.

setDefaultTimeout(60_000);

const EXTRA_FIELDS = 20_000;

let db: TestDatabase;
let queues: TestQueues;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
});

afterAll(async () => {
  await queues?.delete();
  await db?.drop();
});

describe('a message with thousands of invalid fields', () => {
  it('dead-letters it with a detail that stays within the limit, in the log and in the copy', async () => {
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    const wallet = await newWallet(db);
    const extra = Object.fromEntries(
      Array.from({ length: EXTRA_FIELDS }, (_, index) => [`f${index}`, 0]),
    );
    const body = JSON.stringify({ ...wagerMessage(wallet), ...extra });
    const brokerMessageId = await queues.send(body, { groupId: wallet.id });

    consumer.start();
    try {
      const [copy] = await receiveAll(queues, 'dlq', 1);
      const line = await pollUntil(
        'the message handled',
        async () => harness.logger.withMessage('queue message handled')[0],
      );
      await waitUntilEmpty(queues, 'queue');

      const attributes = attributesOf(copy ?? {});
      expect(attributes).toMatchObject({
        deadLetterReason: 'INVALID_MESSAGE',
        sourceMessageId: brokerMessageId,
      });
      expect(copy?.Body).toBe(body);
      const detail = String(line.fields.detail);
      expect(line.fields).toMatchObject({ disposition: 'DEAD_LETTER', reason: 'INVALID_MESSAGE' });
      expect(detail.length).toBeLessThanOrEqual(DEAD_LETTER_DETAIL_MAX_LENGTH);
      expect(detail).toEndWith(`; and ${EXTRA_FIELDS - 20} more`);
      expect(attributes.deadLetterDetail).toBe(detail);
      expect(JSON.stringify(harness.logger.lines).length).toBeLessThan(
        10 * DEAD_LETTER_DETAIL_MAX_LENGTH,
      );
    } finally {
      await consumer.stop();
    }
  });
});
