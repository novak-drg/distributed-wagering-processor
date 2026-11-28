import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  expectEveryWalletIntact,
  inboxRow,
  newWallet,
  transactionsOf,
  type WalletRef,
  walletState,
} from '../wagering-application/support.ts';
import {
  attributesOf,
  type ConsumerHarness,
  createConsumerHarness,
  receiveAll,
  waitUntilEmpty,
} from './support.ts';

markSensitiveAmount('75.00');

// Section 9 (idempotency): the Idempotency-Key of the API never has a space or a tab at its ends,
// because the HTTP parser strips them. A key that has them in a queue message is refused as an
// invalid message, so the queue does not take as another key what the API takes as the same one.

setDefaultTimeout(60_000);

let db: TestDatabase;
let queues: TestQueues;
let harness: ConsumerHarness;
let consumer: SqsQueueConsumer | undefined;
let wallet: WalletRef;
let deadLetters: Message[];
let valid: ReturnType<typeof wagerMessage>;
/** The refused messages: their broker ids and message ids. */
const padded: { brokerMessageId: string; messageId: string }[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createConsumerHarness(db, queues);
  wallet = await newWallet(db);

  valid = wagerMessage(wallet);
  // The same operation, its key with a space on each side and with a tab on each side.
  for (const edge of [' ', '\t']) {
    const message = wagerMessage(wallet, {
      data: {
        externalTransactionId: valid.data.externalTransactionId,
        idempotencyKey: `${edge}${valid.data.idempotencyKey}${edge}`,
      },
    });
    padded.push({
      brokerMessageId: await queues.send(JSON.stringify(message), { groupId: wallet.id }),
      messageId: message.messageId,
    });
  }
  await queues.send(JSON.stringify(valid), { groupId: wallet.id });

  consumer = harness.consumer();
  consumer.start();
  await waitUntilEmpty(queues, 'queue');
  await pollUntil('every message handled', async () =>
    harness.logger.withMessage('queue message handled').length === 3 ? true : undefined,
  );
  await consumer.stop();
  deadLetters = await receiveAll(queues, 'dlq', 2);
});

afterAll(async () => {
  await consumer?.stop();
  await queues?.delete();
  await db?.drop();
});

describe('a queue message whose idempotency key has a space or a tab at its ends', () => {
  it('is dead-lettered as an invalid message, naming the rule and not the key', () => {
    expect(deadLetters).toHaveLength(2);
    expect(deadLetters.map((copy) => attributesOf(copy).sourceMessageId).sort()).toEqual(
      padded.map((message) => message.brokerMessageId).sort(),
    );
    for (const copy of deadLetters) {
      expect(attributesOf(copy)).toMatchObject({
        deadLetterReason: 'INVALID_MESSAGE',
        deadLetterDetail: 'data.idempotencyKey: must not start or end with a space or a tab',
      });
    }
    expect(
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
    ).toBe(2);
  });

  it('creates no transaction and no inbox row, and the same key without them applies once', async () => {
    const transactions = await transactionsOf(db, wallet.id);

    expect(transactions.map((tx) => [tx.kind, tx.status])).toEqual([['BET', 'PROCESSED']]);
    expect(transactions.map((tx) => tx.idempotencyKey)).toEqual([valid.data.idempotencyKey]);
    for (const message of padded) {
      expect(await inboxRow(db, message.messageId)).toBeUndefined();
    }
    expect((await inboxRow(db, valid.messageId))?.processedAt).not.toBeNull();
    expect((await walletState(db, wallet.id)).balance).toBe('75.00');
    expect(await expectEveryWalletIntact(db)).toBe(1);
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
  });
});
