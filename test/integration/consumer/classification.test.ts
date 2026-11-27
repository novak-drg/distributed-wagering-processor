import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { Message } from '@aws-sdk/client-sqs';
import type { SqsQueueConsumer } from '../../../src/messaging/sqs/sqs-queue-consumer.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { type WagerMessage, wagerMessage } from '../support/wager-messages.ts';
import {
  eventsOf,
  inboxRow,
  newWallet,
  transactionsOf,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  attributesOf,
  type ConsumerHarness,
  createConsumerHarness,
  expectInvariant,
  receiveAll,
  waitUntilEmpty,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('30.00', '500.00');

// Section 10 ("distinguish business, transient and permanent errors") and section 13 ("retry and
// DLQ"): every outcome the consumer acks or dead-letters at once, against real queues. One batch
// of sends, one group per case, so each case keeps its own order; then each test reads one part
// of the result.

setDefaultTimeout(60_000);

interface Sent {
  readonly label: string;
  readonly brokerMessageId: string;
  readonly body: string;
  readonly groupId: string;
  readonly correlationId: string;
}

/** The dead-lettered cases: reason and detail of each. */
const DEAD_LETTERED = {
  idempotencyConflict: { reason: 'IDEMPOTENCY_CONFLICT', detail: undefined },
  externalConflict: { reason: 'EXTERNAL_TRANSACTION_CONFLICT', detail: undefined },
  walletNotFound: { reason: 'WALLET_NOT_FOUND', detail: undefined },
  messageIdConflict: { reason: 'MESSAGE_ID_CONFLICT', detail: undefined },
  invalidJson: { reason: 'INVALID_MESSAGE', detail: 'body: is not valid JSON' },
  invalidEnvelope: {
    reason: 'INVALID_MESSAGE',
    detail: 'type: must be one of: WagerTransactionRequested',
  },
  invalidCommand: { reason: 'INVALID_COMMAND', detail: 'BET does not take a reference' },
} as const;

type DeadLetteredCase = keyof typeof DEAD_LETTERED;

let db: TestDatabase;
let queues: TestQueues;
let harness: ConsumerHarness;
let consumer: SqsQueueConsumer | undefined;
const sent = new Map<string, Sent>();
const messages = new Map<string, WagerMessage>();
const wallets = new Map<string, WalletRef>();
let deadLetters: Map<string, Message>;

async function send(label: string, body: string, groupId: string): Promise<void> {
  const correlationId = `correlation-${label}`;
  const brokerMessageId = await queues.send(body, { groupId, correlationId });
  sent.set(label, { label, brokerMessageId, body, groupId, correlationId });
}

async function sendMessage(label: string, message: WagerMessage): Promise<void> {
  messages.set(label, message);
  await send(label, JSON.stringify(message), message.data.walletId);
}

function sentOf(label: string): Sent {
  const known = sent.get(label);
  if (known === undefined) {
    throw new Error(`nothing sent as ${label}`);
  }
  return known;
}

function messageOf(label: string): WagerMessage {
  const known = messages.get(label);
  if (known === undefined) {
    throw new Error(`no message ${label}`);
  }
  return known;
}

function walletOf(label: string): WalletRef {
  const known = wallets.get(label);
  if (known === undefined) {
    throw new Error(`no wallet ${label}`);
  }
  return known;
}

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  harness = createConsumerHarness(db, queues);
  for (const label of ['rejected', 'idempotency', 'external', 'messageId', 'envelope', 'command']) {
    wallets.set(label, await newWallet(db));
  }

  // A BET above the balance: a business rejection, recorded and acked.
  await sendMessage(
    'rejected',
    wagerMessage(walletOf('rejected'), {
      data: { money: { amount: '500.00', currency: 'BRL' } },
    }),
  );

  // The key of an applied BET, with another payload.
  const keyOwner = wagerMessage(walletOf('idempotency'));
  await sendMessage('idempotencyOriginal', keyOwner);
  await sendMessage(
    'idempotencyConflict',
    wagerMessage(walletOf('idempotency'), {
      data: {
        idempotencyKey: keyOwner.data.idempotencyKey,
        money: { amount: '30.00', currency: 'BRL' },
      },
    }),
  );

  // The provider transaction of an applied BET, under another key.
  const externalOwner = wagerMessage(walletOf('external'));
  await sendMessage('externalOriginal', externalOwner);
  await sendMessage(
    'externalConflict',
    wagerMessage(walletOf('external'), {
      data: {
        externalTransactionId: externalOwner.data.externalTransactionId,
        idempotencyKey: `provider-a:other-key-${newId()}`,
      },
    }),
  );

  await sendMessage('walletNotFound', wagerMessage({ id: newId(), playerId: `player-${newId()}` }));

  // The messageId of an applied BET, reused for another payload.
  const idOwner = wagerMessage(walletOf('messageId'));
  await sendMessage('messageIdOriginal', idOwner);
  await sendMessage(
    'messageIdConflict',
    wagerMessage(walletOf('messageId'), {
      messageId: idOwner.messageId,
      data: { money: { amount: '30.00', currency: 'BRL' } },
    }),
  );

  const invalidJson = '{"messageId": "msg-1", "type": not json';
  markSensitiveText(invalidJson);
  await send('invalidJson', invalidJson, 'invalid-json');
  await send(
    'invalidEnvelope',
    JSON.stringify({ ...wagerMessage(walletOf('envelope')), type: 'WagerTransactionProcessed' }),
    walletOf('envelope').id,
  );
  // Passes the schema; the domain refuses it before any I/O.
  await sendMessage(
    'invalidCommand',
    wagerMessage(walletOf('command'), { data: { referenceExternalTransactionId: 'ext-other' } }),
  );

  consumer = harness.consumer();
  consumer.start();
  await waitUntilEmpty(queues, 'queue');
  await pollUntil('every message handled', async () =>
    harness.logger.withMessage('queue message handled').length === sent.size ? true : undefined,
  );
  await consumer.stop();
  const copies = await receiveAll(queues, 'dlq', Object.keys(DEAD_LETTERED).length);
  deadLetters = new Map(copies.map((copy) => [attributesOf(copy).sourceMessageId ?? '', copy]));
});

afterAll(async () => {
  await consumer?.stop();
  await queues?.delete();
  await db?.drop();
});

describe('classification of the outcomes', () => {
  it('acks a business rejection: recorded with its failure code and event', async () => {
    const [tx] = await transactionsOf(db, walletOf('rejected').id);

    expect(tx).toMatchObject({ status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' });
    expect((await eventsOf(db, tx?.id ?? '')).map((event) => event.eventType)).toEqual([
      'WagerTransactionRejected',
    ]);
    expect((await inboxRow(db, messageOf('rejected').messageId))?.processedAt).not.toBeNull();
    expect(deadLetters.has(sentOf('rejected').brokerMessageId)).toBe(false);
    const line = harness.logger
      .withMessage('queue message handled')
      .find((candidate) => candidate.fields.brokerMessageId === sentOf('rejected').brokerMessageId);
    expect(line?.level).toBe('info');
    expect(line?.fields).toMatchObject({ disposition: 'ACK', reason: 'REJECTED' });
  });

  it('dead-letters every permanent case with its reason, detail and source attributes', () => {
    expect(deadLetters.size).toBe(Object.keys(DEAD_LETTERED).length);
    for (const [label, expected] of Object.entries(DEAD_LETTERED)) {
      const source = sentOf(label);
      const copy = deadLetters.get(source.brokerMessageId);

      expect(copy?.Body).toBe(source.body);
      expect(copy?.Attributes?.MessageGroupId).toBe(source.groupId);
      expect(copy?.Attributes?.MessageDeduplicationId).toBe(source.brokerMessageId);
      const attributes = attributesOf(copy ?? {});
      // The label names the case in a failure; deadLetteredAt is checked on its own below.
      const actual: Record<string, string | undefined> = {
        label,
        ...attributes,
        deadLetteredAt: undefined,
      };
      expect(actual).toEqual({
        label,
        deadLetterReason: expected.reason,
        ...(expected.detail === undefined ? {} : { deadLetterDetail: expected.detail }),
        sourceMessageId: source.brokerMessageId,
        sourceQueue: queues.names.queue,
        receiveCount: '1',
        correlationId: source.correlationId,
        deadLetteredAt: undefined,
      });
      expect(copy?.MessageAttributes?.receiveCount?.DataType).toBe('Number');
      expect(new Date(attributes.deadLetteredAt ?? '').toISOString()).toBe(
        attributes.deadLetteredAt ?? '',
      );
    }
  });

  it('leaves the source queue empty and counts and logs each dead letter by reason', async () => {
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
    expect(
      harness.counter('queue_messages_dead_lettered_total', { reason: 'INVALID_MESSAGE' }),
    ).toBe(2);
    for (const reason of [
      'IDEMPOTENCY_CONFLICT',
      'EXTERNAL_TRANSACTION_CONFLICT',
      'WALLET_NOT_FOUND',
      'MESSAGE_ID_CONFLICT',
      'INVALID_COMMAND',
    ]) {
      expect(harness.counter('queue_messages_dead_lettered_total', { reason })).toBe(1);
    }
    const errors = harness.logger
      .withMessage('queue message handled')
      .filter((line) => line.level === 'error');
    expect(errors.map((line) => line.fields.reason).sort()).toEqual(
      Object.values(DEAD_LETTERED)
        .map((expected) => expected.reason)
        .sort(),
    );
    for (const line of errors) {
      const label = [...sent.values()].find(
        (source) => source.brokerMessageId === line.fields.brokerMessageId,
      )?.label as DeadLetteredCase;
      expect(line.correlationId).toBe(sentOf(label).correlationId);
      expect(line.fields.detail).toBe(DEAD_LETTERED[label].detail);
    }
  });

  it('records no transaction for the dead letters, and leaves their inbox rows unprocessed', async () => {
    const onlyOriginal = async (wallet: string, original: string) => {
      const transactions = await transactionsOf(db, walletOf(wallet).id);
      expect(transactions.map((tx) => tx.idempotencyKey)).toEqual([
        messageOf(original).data.idempotencyKey,
      ]);
      expect((await inboxRow(db, messageOf(original).messageId))?.processedAt).not.toBeNull();
    };
    await onlyOriginal('idempotency', 'idempotencyOriginal');
    await onlyOriginal('external', 'externalOriginal');
    await onlyOriginal('messageId', 'messageIdOriginal');
    for (const label of ['idempotencyConflict', 'externalConflict', 'walletNotFound']) {
      const row = await inboxRow(db, messageOf(label).messageId);
      expect({ label, processedAt: row?.processedAt }).toEqual({ label, processedAt: null });
    }
    const missing = await db.sql<{ count: number }>(
      'SELECT count(*)::integer AS count FROM wager_transactions WHERE wallet_id = ?',
      [messageOf('walletNotFound').data.walletId],
    );
    expect(missing[0]?.count).toBe(0);

    // The reused messageId keeps the row and the hash of the first payload.
    const [original] = await transactionsOf(db, walletOf('messageId').id);
    expect((await inboxRow(db, messageOf('messageIdOriginal').messageId))?.payloadHash).toBe(
      original?.payloadHash ?? '',
    );

    // Refused before the use case opened a transaction: no inbox row, no transaction.
    expect(await inboxRow(db, messageOf('invalidCommand').messageId)).toBeUndefined();
    expect(await transactionsOf(db, walletOf('command').id)).toEqual([]);
    expect(await transactionsOf(db, walletOf('envelope').id)).toEqual([]);
    const [inbox] = await db.sql<{ count: number }>(
      'SELECT count(*)::integer AS count FROM inbox_messages',
    );
    expect(inbox?.count).toBe(7);

    for (const label of wallets.keys()) {
      await expectInvariant(db, harness, walletOf(label).id);
    }
  });

  it('logs no player, key, amount or message body', () => {
    const logged = JSON.stringify(harness.logger.lines);

    for (const message of messages.values()) {
      expect(logged).not.toContain(message.data.playerId);
      expect(logged).not.toContain(message.data.idempotencyKey);
      // Quoted: an amount is a string; a bare 25.00 could be part of a duration.
      expect(logged).not.toContain(`"${message.data.money.amount}"`);
    }
    expect(logged).not.toContain('not json');
  });
});
