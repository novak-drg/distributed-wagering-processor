import { describe, expect, test } from 'bun:test';
import type { StoredTransaction } from '../support/verify.ts';
import {
  BATCH_SIZE,
  batchesOf,
  duplicatesCounted,
  expectedBalances,
  isDuplicated,
  messageIdOf,
  messageIdPrefix,
  messagesAppliedOnce,
  nothingDeadLettered,
  type PlannedMessage,
  planMessages,
  timeToApplyMs,
} from './queue.ts';

const wallets = [
  { id: 'w0', playerId: 'p0', initialBalance: '100000.00' },
  { id: 'w1', playerId: 'p1', initialBalance: '100000.00' },
];

const planned = (count: number): PlannedMessage[] => planMessages('load-run', wallets, count, 1, 1);

const storedFor = (message: PlannedMessage, status = 'PROCESSED'): StoredTransaction => ({
  id: `tx-${message.messageId}`,
  idempotencyKey: message.key,
  externalTransactionId: message.messageId.slice('msg-'.length),
  walletId: message.walletId,
  kind: 'BET',
  status,
  failureCode: null,
  amount: '1.00',
});

describe('isDuplicated', () => {
  test('one message in ten, the last of each ten', () => {
    const indexes = Array.from({ length: 500 }, (_, index) => index);
    expect(indexes.filter(isDuplicated)).toHaveLength(50);
    expect(indexes.filter(isDuplicated).slice(0, 3)).toEqual([9, 19, 29]);
  });
});

describe('planMessages', () => {
  test('BETs of 1.00 over the wallets in turn, each with its own key and message id', () => {
    const messages = planned(4);
    expect(messages.map((message) => message.walletId)).toEqual(['w0', 'w1', 'w0', 'w1']);
    expect(new Set(messages.map((message) => message.key)).size).toBe(4);
    const first = messages[0] as PlannedMessage;
    expect(first.messageId).toBe('msg-queue-1-0-1-0-0');
    expect(first.key).toBe('load-run:queue-1-0-1-0-0');
    const body = JSON.parse(first.body);
    expect(body).toMatchObject({
      messageId: first.messageId,
      type: 'WagerTransactionRequested',
      data: {
        providerId: 'load-run',
        externalTransactionId: 'queue-1-0-1-0-0',
        idempotencyKey: first.key,
        playerId: 'p0',
        walletId: 'w0',
        kind: 'BET',
        money: { amount: '1.00', currency: 'BRL' },
      },
    });
  });

  test('the prefix of a repetition takes in all of its messages and none of another', () => {
    const prefix = messageIdPrefix(1, 1);
    expect(planned(25).every((message) => message.messageId.startsWith(prefix))).toBe(true);
    for (const [instances, repetition] of [
      [1, 10],
      [1, 11],
      [3, 1],
      [11, 1],
    ] as const) {
      expect(messageIdOf(instances, repetition, 5).startsWith(prefix)).toBe(false);
    }
  });
});

describe('batchesOf', () => {
  const messages = planned(95);
  const batches = batchesOf(messages);
  const entries = batches.flat();

  test('sends every message once and each duplicate once more, in order', () => {
    expect(entries).toHaveLength(95 + 9);
    const firsts = entries.filter((entry) => entry.deduplicationId === entry.messageId);
    expect(firsts.map((entry) => entry.messageId)).toEqual(messages.map((m) => m.messageId));
    expect(new Set(entries.map((entry) => entry.deduplicationId)).size).toBe(entries.length);
  });

  test('never more than a batch, and a duplicate right after its original in the same batch', () => {
    for (const batch of batches) {
      expect(batch.length).toBeGreaterThan(0);
      expect(batch.length).toBeLessThanOrEqual(BATCH_SIZE);
      batch.forEach((entry, index) => {
        if (entry.deduplicationId !== entry.messageId) {
          const original = batch[index - 1];
          expect(original?.messageId).toBe(entry.messageId);
          expect(original?.deduplicationId).toBe(entry.messageId);
          expect(entry.body).toBe(original?.body as string);
          expect(entry.groupId).toBe(original?.groupId as string);
        }
      });
    }
  });

  test('the group of a message is its wallet', () => {
    expect(entries.every((entry) => entry.groupId === 'w0' || entry.groupId === 'w1')).toBe(true);
  });
});

describe('timeToApplyMs', () => {
  test('processed_at minus the send of the batch, for the applied messages only', () => {
    const sentAt = new Map([
      ['a', 1_000],
      ['b', 1_000],
      ['c', 1_010],
    ]);
    const rows = [
      { messageId: 'a', processedEpochMs: 1_050 },
      { messageId: 'b', processedEpochMs: null },
      { messageId: 'c', processedEpochMs: 1_012 },
    ];
    expect([...timeToApplyMs(rows, sentAt)]).toEqual([50, 2]);
  });
});

describe('the oracle', () => {
  const messages = planned(6);
  const rows = messages.map((message) => ({ messageId: message.messageId, processedEpochMs: 1 }));

  test('expected balances subtract 1.00 for every message whose transaction is PROCESSED', () => {
    const [m0, m1, m2, m3] = messages as [
      PlannedMessage,
      PlannedMessage,
      PlannedMessage,
      PlannedMessage,
    ];
    const stored = [storedFor(m0), storedFor(m1), storedFor(m2), storedFor(m3, 'REJECTED')];
    expect(expectedBalances(wallets, messages, stored)).toEqual(
      new Map([
        ['w0', '99998.00'],
        ['w1', '99999.00'],
      ]),
    );
  });

  test('every message applied once passes when each one is processed with one transaction', () => {
    const check = messagesAppliedOnce(
      messages,
      rows,
      messages.map((message) => storedFor(message)),
    );
    expect(check.passed).toBe(true);
    expect(check.detail).toBe(
      '6 messages: 0 not processed in the inbox, 0 without exactly one transaction, 0 not PROCESSED',
    );
  });

  test('every message applied once fails for a missing row, a missing transaction or a rejection', () => {
    const [m0, m1, m2] = messages as [PlannedMessage, PlannedMessage, PlannedMessage];
    const stored = messages
      .filter((message) => message !== m1)
      .map((message) => storedFor(message, message === m2 ? 'REJECTED' : 'PROCESSED'));
    const check = messagesAppliedOnce(
      messages,
      rows.map((row) =>
        row.messageId === m0.messageId ? { ...row, processedEpochMs: null } : row,
      ),
      stored,
    );
    expect(check.passed).toBe(false);
    expect(check.detail).toStartWith(
      '6 messages: 1 not processed in the inbox, 1 without exactly one transaction, 2 not PROCESSED, e.g.',
    );
  });

  test('a repetition without messages does not pass', () => {
    expect(messagesAppliedOnce([], [], []).passed).toBe(false);
  });

  test('the dead-letter queue is compared with what it held before the repetition', () => {
    const empty = { visible: 0, notVisible: 0 };
    const two = { visible: 2, notVisible: 0 };
    expect(nothingDeadLettered(two, two, 0)).toEqual({
      name: 'no message dead-lettered',
      passed: true,
      detail:
        '0 more in the dead-letter queue than before the repetition, 2 in it; queue_messages_dead_lettered_total grew by 0',
    });
    expect(nothingDeadLettered(empty, { visible: 0, notVisible: 1 }, 0).passed).toBe(false);
  });

  test('a dead letter counted by the instances fails even when the queue looks unchanged', () => {
    const empty = { visible: 0, notVisible: 0 };
    expect(nothingDeadLettered(empty, empty, 1).passed).toBe(false);
    const unread = nothingDeadLettered(empty, empty, Number.NaN);
    expect(unread.passed).toBe(true);
    expect(unread.detail).toEndWith('queue_messages_dead_lettered_total not read');
  });

  test('duplicate deliveries must equal the duplicates sent, and a counter not read fails', () => {
    expect(duplicatesCounted(50, 50).passed).toBe(true);
    expect(duplicatesCounted(50, 49).passed).toBe(false);
    expect(duplicatesCounted(50, Number.NaN)).toEqual({
      name: 'duplicate deliveries counted',
      passed: false,
      detail: '50 duplicates sent; duplicate_deliveries_total not read',
    });
  });

  test('no duplicate sent fails as not exercised', () => {
    expect(duplicatesCounted(0, 0)).toEqual({
      name: 'duplicate deliveries counted',
      passed: false,
      detail: 'not exercised: 0 duplicates sent, 0 counted by duplicate_deliveries_total',
    });
  });
});
