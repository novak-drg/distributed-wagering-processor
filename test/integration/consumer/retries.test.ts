import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createObserver,
  eventsOf,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
} from '../wagering-application/support.ts';
import {
  attributesOf,
  type ConsumerHarness,
  createConsumerHarness,
  expectInvariant,
  type HeldLock,
  holdWalletLock,
  receiveAll,
  waitUntilEmpty,
} from './support.ts';

// Section 10 ("transient errors: retry with backoff; a limit of attempts before the DLQ") and
// section 13 ("retry and DLQ"). The test holds the wallet row lock from a session of its own and
// the consumer's transactions give up waiting after 200 ms, so every attempt fails as
// LOCK_TIMEOUT for as long as the test holds the lock. Progress is followed through the metrics
// and the queues, never through elapsed time.

setDefaultTimeout(60_000);

const LOCK_TIMEOUT_MS = 200;

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

interface Scenario {
  readonly queues: TestQueues;
  readonly harness: ConsumerHarness;
}

/**
 * Runs `test` with its own queues and a consumer harness whose lock waits end after 200 ms, then
 * stops every consumer it started, releases every lock it took and deletes the queues.
 */
async function scenario(
  maxReceiveCount: number,
  test: (
    context: Scenario & {
      lock: (walletId: string) => Promise<HeldLock>;
      start: () => void;
    },
  ) => Promise<void>,
): Promise<void> {
  const queues = await createTestQueues({ maxReceiveCount });
  const harness = createConsumerHarness(db, queues, {
    lockTimeoutMs: LOCK_TIMEOUT_MS,
    statementTimeoutMs: 10_000,
  });
  const consumer = harness.consumer();
  const locks: HeldLock[] = [];
  try {
    await test({
      queues,
      harness,
      lock: async (walletId) => {
        const held = await holdWalletLock(observer, walletId);
        locks.push(held);
        return held;
      },
      start: () => consumer.start(),
    });
  } finally {
    await consumer.stop();
    for (const held of locks) {
      await held.release();
    }
    await queues.delete();
  }
}

function retriesOf(harness: ConsumerHarness): number {
  return harness.counter('queue_message_retries_total', { reason: 'LOCK_TIMEOUT' });
}

describe('retries of a transient failure', () => {
  it('backs off on every receive and dead-letters the message on the last one', async () => {
    await scenario(3, async ({ queues, harness, lock, start }) => {
      const wallet = await newWallet(db);
      await lock(wallet.id);
      const message = wagerMessage(wallet);
      const brokerMessageId = await queues.send(JSON.stringify(message), {
        groupId: wallet.id,
        correlationId: 'correlation-exhausted',
      });

      start();
      const [copy] = await receiveAll(queues, 'dlq', 1);
      // The line is written once the copy is sent and the source deleted.
      await pollUntil(
        'the third receive handled',
        async () => harness.logger.withMessage('queue message handled')[2],
      );

      expect(retriesOf(harness)).toBe(2);
      expect(harness.counter('transient_failures_total', { reason: 'LOCK_TIMEOUT' })).toBe(3);
      expect(
        harness.counter('queue_messages_dead_lettered_total', { reason: 'RETRIES_EXHAUSTED' }),
      ).toBe(1);
      expect(copy?.Body).toBe(JSON.stringify(message));
      expect(attributesOf(copy ?? {})).toMatchObject({
        deadLetterReason: 'RETRIES_EXHAUSTED',
        deadLetterDetail: 'LOCK_TIMEOUT',
        sourceMessageId: brokerMessageId,
        receiveCount: '3',
        correlationId: 'correlation-exhausted',
      });
      const handled = harness.logger.withMessage('queue message handled');
      expect(handled.map((line) => [line.fields.receiveCount, line.fields.reason])).toEqual([
        [1, 'LOCK_TIMEOUT'],
        [2, 'LOCK_TIMEOUT'],
        [3, 'RETRIES_EXHAUSTED'],
      ]);
      expect(handled.map((line) => line.level)).toEqual(['warn', 'warn', 'error']);
      await waitUntilEmpty(queues, 'queue');
      // Every attempt rolled back, the inbox row with it.
      expect(await transactionsOf(db, wallet.id)).toEqual([]);
      expect(await inboxRow(db, message.messageId)).toBeUndefined();
    });
  });

  it('applies the message on the next receive once the lock is free', async () => {
    await scenario(3, async ({ queues, harness, lock, start }) => {
      const wallet = await newWallet(db);
      const held = await lock(wallet.id);
      const message = wagerMessage(wallet);
      await queues.send(JSON.stringify(message), { groupId: wallet.id });

      start();
      await pollUntil('the first retry', async () => (retriesOf(harness) >= 1 ? true : undefined));
      await held.release();
      await waitUntilEmpty(queues, 'queue');
      await pollUntil('the message processed', async () =>
        harness.logger
          .withMessage('queue message handled')
          .find((line) => line.fields.reason === 'PROCESSED'),
      );

      expect(retriesOf(harness)).toBe(1);
      expect(
        harness.logger
          .withMessage('queue message handled')
          .map((line) => [line.fields.receiveCount, line.fields.reason]),
      ).toEqual([
        [1, 'LOCK_TIMEOUT'],
        [2, 'PROCESSED'],
      ]);
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.status)).toEqual(['PROCESSED']);
      expect((await inboxRow(db, message.messageId))?.processedAt).not.toBeNull();
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, wallet.id);
    });
  });

  it('keeps one correlation id across the deliveries of a message sent without one', async () => {
    await scenario(3, async ({ queues, harness, lock, start }) => {
      const wallet = await newWallet(db);
      const held = await lock(wallet.id);
      const message = wagerMessage(wallet);
      // The message of section 10 carries no correlationId attribute.
      const brokerMessageId = await queues.send(JSON.stringify(message), { groupId: wallet.id });

      start();
      await pollUntil('the first retry', async () => (retriesOf(harness) >= 1 ? true : undefined));
      await held.release();
      await pollUntil('the message processed', async () =>
        harness.logger
          .withMessage('queue message handled')
          .find((line) => line.fields.reason === 'PROCESSED'),
      );

      const handled = harness.logger.withMessage('queue message handled');
      expect(
        handled.map((line) => [line.fields.receiveCount, line.fields.reason, line.correlationId]),
      ).toEqual([
        [1, 'LOCK_TIMEOUT', brokerMessageId],
        [2, 'PROCESSED', brokerMessageId],
      ]);
      const [transaction] = await transactionsOf(db, wallet.id);
      const [stored] = await db.sql<{ correlation_id: string | null }>(
        'SELECT correlation_id FROM wager_transactions WHERE id = ?',
        [transaction?.id],
      );
      expect(stored?.correlation_id).toBe(brokerMessageId);
      const events = await eventsOf(db, transaction?.id ?? '');
      expect(events.length).toBeGreaterThan(0);
      expect(events.every((event) => event.payload.correlationId === brokerMessageId)).toBe(true);
      await expectInvariant(db, harness, wallet.id);
    });
  });

  it('gives the messages behind a dead-lettered one in its group attempts of their own', async () => {
    await scenario(3, async ({ queues, harness, lock, start }) => {
      const wallet = await newWallet(db);
      const held = await lock(wallet.id);
      const messages = [wagerMessage(wallet), wagerMessage(wallet), wagerMessage(wallet)];
      for (const message of messages) {
        await queues.send(JSON.stringify(message), { groupId: wallet.id });
      }
      const [first, ...behind] = messages;
      const handledOf = (messageId: string | undefined) =>
        harness.logger
          .withMessage('queue message handled')
          .filter((line) => line.fields.messageId === messageId)
          .map((line) => [line.fields.receiveCount, line.fields.reason]);
      const decided = (messageId: string) =>
        handledOf(messageId).some(([, reason]) => reason !== 'LOCK_TIMEOUT');

      start();
      // The first one uses up its three attempts while the lock is held.
      const [copy] = await receiveAll(queues, 'dlq', 1);
      await pollUntil('the first message dead-lettered', async () =>
        decided(first?.messageId ?? '') ? true : undefined,
      );
      await held.release();
      await waitUntilEmpty(queues, 'queue');
      await pollUntil('the messages behind it decided', async () =>
        behind.every((message) => decided(message.messageId)) ? true : undefined,
      );

      expect(handledOf(first?.messageId)).toEqual([
        [1, 'LOCK_TIMEOUT'],
        [2, 'LOCK_TIMEOUT'],
        [3, 'RETRIES_EXHAUSTED'],
      ]);
      expect(attributesOf(copy ?? {})).toMatchObject({
        deadLetterReason: 'RETRIES_EXHAUSTED',
        receiveCount: '3',
      });
      // Each message behind it was first received once the first left the group: every receive of
      // it was an evaluation of its own, the first one on receive 1, and it was applied.
      for (const message of behind) {
        const handled = handledOf(message.messageId);
        expect(handled.map(([receiveCount]) => receiveCount)).toEqual(
          handled.map((_, index) => index + 1),
        );
        expect(handled.at(-1)).toEqual([handled.length, 'PROCESSED']);
        expect((await inboxRow(db, message.messageId))?.processedAt).not.toBeNull();
      }
      expect(await inboxRow(db, first?.messageId ?? '')).toBeUndefined();
      const applied = await transactionsOf(db, wallet.id);
      expect(applied.map((tx) => [tx.idempotencyKey, tx.status]).sort()).toEqual(
        behind.map((message) => [message.data.idempotencyKey, 'PROCESSED']).sort(),
      );
      // Only the first message reached the dead-letter queue.
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 1 });
      await expectInvariant(db, harness, wallet.id);
    });
  });

  it('holds the rest of a retried group back while the other groups go on', async () => {
    await scenario(10, async ({ queues, harness, lock, start }) => {
      const walletA = await newWallet(db);
      const walletB = await newWallet(db);
      const held = await lock(walletA.id);
      const a1 = wagerMessage(walletA);
      const a2 = wagerMessage(walletA);
      const b1 = wagerMessage(walletB);
      await queues.send(JSON.stringify(a1), { groupId: walletA.id });
      await queues.send(JSON.stringify(a2), { groupId: walletA.id });
      await queues.send(JSON.stringify(b1), { groupId: walletB.id });

      const handledOf = (messageId: string) =>
        harness.logger
          .withMessage('queue message handled')
          .filter((line) => line.fields.messageId === messageId)
          .map((line) => line.fields.reason);

      start();
      await pollUntil('B1 applied and A1 retried', async () =>
        handledOf(b1.messageId).includes('PROCESSED') &&
        handledOf(a1.messageId).includes('LOCK_TIMEOUT')
          ? true
          : undefined,
      );

      // A2 waits behind A1's retry without being received: only A1 has been tried on wallet A.
      expect(handledOf(a2.messageId)).toEqual([]);
      expect(handledOf(a1.messageId).every((reason) => reason === 'LOCK_TIMEOUT')).toBe(true);
      expect(handledOf(b1.messageId)).toEqual(['PROCESSED']);
      expect(await transactionsOf(db, walletA.id)).toEqual([]);

      await held.release();
      await waitUntilEmpty(queues, 'queue');
      const appliedA = await pollUntil('A1 and A2 applied', async () => {
        const transactions = await transactionsOf(db, walletA.id);
        return transactions.length === 2 ? transactions : undefined;
      });
      await pollUntil('A2 handled', async () => handledOf(a2.messageId)[0]);
      expect(handledOf(a1.messageId).at(-1)).toBe('PROCESSED');
      expect(handledOf(a2.messageId)).toEqual(['PROCESSED']);

      const versionOf = async (key: string): Promise<number | undefined> => {
        const tx = appliedA.find((candidate) => candidate.idempotencyKey === key);
        const entries = await ledgerOf(db, walletA.id);
        return entries.find((entry) => entry.transactionId === tx?.id)?.walletVersion;
      };
      const [versionA1, versionA2] = [
        await versionOf(a1.data.idempotencyKey),
        await versionOf(a2.data.idempotencyKey),
      ];
      expect(versionA1).toBeNumber();
      expect(versionA2).toBe((versionA1 ?? 0) + 1);
      expect(appliedA.every((tx) => tx.status === 'PROCESSED')).toBe(true);
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, walletA.id);
      await expectInvariant(db, harness, walletB.id);
    });
  });
});
