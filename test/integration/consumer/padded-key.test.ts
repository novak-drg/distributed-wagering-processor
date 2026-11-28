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

// Section 9 (idempotency): the Idempotency-Key of the API never has spaces at its ends, because the
// HTTP parser strips them. A key that has them in a queue message is refused as an invalid message,
// so the queue does not take as another key what the API takes as the same one.

setDefaultTimeout(60_000);

let db: TestDatabase;
let queues: TestQueues;
let harness: ConsumerHarness;
let consumer: SqsQueueConsumer | undefined;
let wallet: WalletRef;
let deadLetters: Message[];
let paddedBrokerId: string;
let paddedMessageId: string;
let valid: ReturnType<typeof wagerMessage>;

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createConsumerHarness(db, queues);
  wallet = await newWallet(db);

  valid = wagerMessage(wallet);
  // The same operation, its key with a space on each side.
  const padded = wagerMessage(wallet, {
    data: {
      externalTransactionId: valid.data.externalTransactionId,
      idempotencyKey: ` ${valid.data.idempotencyKey} `,
    },
  });
  paddedMessageId = padded.messageId;
  paddedBrokerId = await queues.send(JSON.stringify(padded), { groupId: wallet.id });
  await queues.send(JSON.stringify(valid), { groupId: wallet.id });

  consumer = harness.consumer();
  consumer.start();
  await waitUntilEmpty(queues, 'queue');
  await pollUntil('both messages handled', async () =>
    harness.logger.withMessage('queue message handled').length === 2 ? true : undefined,
  );
  await consumer.stop();
  deadLetters = await receiveAll(queues, 'dlq', 1);
});

afterAll(async () => {
  await consumer?.stop();
  await queues?.delete();
  await db?.drop();
});

describe('a queue message whose idempotency key has spaces at its ends', () => {
  it('is dead-lettered as an invalid message, naming the rule and not the key', () => {
    expect(deadLetters).toHaveLength(1);
    expect(attributesOf(deadLetters[0] ?? {})).toMatchObject({
      sourceMessageId: paddedBrokerId,
      deadLetterReason: 'INVALID_MESSAGE',
      deadLetterDetail: 'data.idempotencyKey: must not start or end with whitespace',
    });
    expect(
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
    ).toBe(1);
  });

  it('creates no transaction and no inbox row, and the same key without spaces applies once', async () => {
    const transactions = await transactionsOf(db, wallet.id);

    expect(transactions.map((tx) => [tx.kind, tx.status])).toEqual([['BET', 'PROCESSED']]);
    expect(transactions.map((tx) => tx.idempotencyKey)).toEqual([valid.data.idempotencyKey]);
    expect(await inboxRow(db, paddedMessageId)).toBeUndefined();
    expect((await inboxRow(db, valid.messageId))?.processedAt).not.toBeNull();
    expect((await walletState(db, wallet.id)).balance).toBe('75.00');
    expect(await expectEveryWalletIntact(db)).toBe(1);
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
  });
});
