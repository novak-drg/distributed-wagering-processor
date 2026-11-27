import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  expectEveryWalletIntact,
  inboxRow,
  ledgerOf,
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

markSensitiveAmount('25.00', '75.00');

// The provider id "internal" belongs to the wallet opening credit and no provider may use it. Sent
// through the queue it is refused as it is over HTTP: dead-lettered with its reason, and neither
// a transaction nor a balance change nor an inbox row comes of it. Two messages, each valid in
// everything else, reach the refusal at its two layers: the schema of the message (the key of the
// derived form "internal:<id>" is reserved) and the domain (any other key).

setDefaultTimeout(60_000);

interface SentMessage {
  readonly brokerMessageId: string;
  readonly messageId: string;
  readonly key: string;
}

let db: TestDatabase;
let queues: TestQueues;
let harness: ConsumerHarness;
let consumer: SqsQueueConsumer | undefined;
let wallet: WalletRef;
let deadLetters: Message[];
const sent = new Map<string, SentMessage>();

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createConsumerHarness(db, queues);
  wallet = await newWallet(db);

  // The default key is "internal:<external id>": the schema refuses the reserved prefix.
  const reservedKey = wagerMessage(wallet, { data: { providerId: 'internal' } });
  // Another key passes the schema; the domain refuses the provider.
  const otherKey = wagerMessage(wallet, {
    data: { providerId: 'internal', idempotencyKey: `key-${newId()}` },
  });
  // A provider message behind them in the same group: the queue goes on.
  const valid = wagerMessage(wallet);
  for (const [label, message] of [
    ['reservedKey', reservedKey],
    ['otherKey', otherKey],
    ['valid', valid],
  ] as const) {
    const brokerMessageId = await queues.send(JSON.stringify(message), { groupId: wallet.id });
    sent.set(label, {
      brokerMessageId,
      messageId: message.messageId,
      key: message.data.idempotencyKey,
    });
  }

  consumer = harness.consumer();
  consumer.start();
  await waitUntilEmpty(queues, 'queue');
  await pollUntil('every message handled', async () =>
    harness.logger.withMessage('queue message handled').length === sent.size ? true : undefined,
  );
  await consumer.stop();
  deadLetters = await receiveAll(queues, 'dlq', 2);
});

afterAll(async () => {
  await consumer?.stop();
  await queues?.delete();
  await db?.drop();
});

function sentOf(label: string): SentMessage {
  const known = sent.get(label);
  if (known === undefined) {
    throw new Error(`nothing sent as ${label}`);
  }
  return known;
}

describe('a message of the reserved provider "internal" sent through the queue', () => {
  it('dead-letters both with INVALID_MESSAGE or INVALID_COMMAND, the second naming the rule', () => {
    const byLabel = (label: string): Record<string, string | undefined> | undefined => {
      const copy = deadLetters.find(
        (candidate) => attributesOf(candidate).sourceMessageId === sentOf(label).brokerMessageId,
      );
      return copy === undefined ? undefined : attributesOf(copy);
    };

    expect(deadLetters).toHaveLength(2);
    expect(byLabel('reservedKey')).toMatchObject({
      deadLetterReason: 'INVALID_MESSAGE',
      deadLetterDetail: expect.stringContaining('must not start with "internal:"'),
    });
    expect(byLabel('otherKey')).toMatchObject({
      deadLetterReason: 'INVALID_COMMAND',
      deadLetterDetail: 'providerId is reserved for internal transactions',
    });
    expect(byLabel('valid')).toBeUndefined();
    expect(
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
    ).toBe(1);
    expect(
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_COMMAND' }),
    ).toBe(1);
  });

  it('applies no transaction for them: only the provider message moved the balance', async () => {
    const transactions = await transactionsOf(db, wallet.id);

    expect(transactions.map((tx) => [tx.kind, tx.status])).toEqual([['BET', 'PROCESSED']]);
    expect(transactions.map((tx) => tx.idempotencyKey)).toEqual([sentOf('valid').key]);
    const [internal] = await db.sql<{ count: number }>(
      "SELECT count(*)::integer AS count FROM wager_transactions WHERE wallet_id = ? AND provider_id = 'internal' AND kind <> 'OPENING'",
      [wallet.id],
    );
    expect(internal?.count).toBe(0);
    expect(await inboxRow(db, sentOf('reservedKey').messageId)).toBeUndefined();
    expect(await inboxRow(db, sentOf('otherKey').messageId)).toBeUndefined();
    expect((await inboxRow(db, sentOf('valid').messageId))?.processedAt).not.toBeNull();
    // The opening credit of 100.00 and the one BET of 25.00.
    expect((await walletState(db, wallet.id)).balance).toBe('75.00');
    expect((await ledgerOf(db, wallet.id)).map((entry) => entry.balanceAfter)).toEqual([
      '100.00',
      '75.00',
    ]);
    expect(await expectEveryWalletIntact(db)).toBe(1);
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
  });
});
