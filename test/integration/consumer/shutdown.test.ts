import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createObserver,
  ledgerOf,
  newWallet,
  transactionsOf,
} from '../wagering-application/support.ts';
import {
  CorrelatedLogger,
  createConsumerHarness,
  expectInvariant,
  holdWalletLock,
  waitForBlockedBy,
  waitUntilEmpty,
} from './support.ts';

// Section 10: on SIGTERM the consumer finishes the messages in progress or gives their visibility
// back. Here stop() is called while the first message of a group waits for a wallet lock the test
// holds: the drain timeout passes and that message is released (the two behind it were never
// received: the group waits for it), and once the lock is free another consumer applies each of
// them exactly once.

setDefaultTimeout(60_000);

/**
 * The message given back at the drain timeout waits for the other loops' long polls (1 s), and the
 * release must start before the cut-off a second after the drain timeout: 1 s leaves 1 s to spare.
 */
const DRAIN_TIMEOUT_MS = 1_000;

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

describe('stopping the consumer', () => {
  it('releases what it could not finish within the drain timeout, and another consumer applies each message once', async () => {
    const queues = await createTestQueues();
    // Lock waits long enough that the message left running is still waiting when the test lets go.
    const harness = createConsumerHarness(db, queues, {
      lockTimeoutMs: 20_000,
      statementTimeoutMs: 30_000,
    });
    const stoppedLogger = new CorrelatedLogger();
    const first = harness.consumer({ drainTimeoutMs: DRAIN_TIMEOUT_MS }, stoppedLogger);
    const second = harness.consumer();
    const wallet = await newWallet(db);
    const held = await holdWalletLock(observer, wallet.id);
    let lockHeld = true;
    try {
      const messages = [wagerMessage(wallet), wagerMessage(wallet), wagerMessage(wallet)];
      for (const message of messages) {
        await queues.send(JSON.stringify(message), { groupId: wallet.id });
      }

      first.start();
      // The first message of the group is being handled: its transaction waits for the lock.
      const waiter = await waitForBlockedBy(observer, held.pid);
      expect(waiter).not.toBe(held.pid);

      await first.stop();

      expect(await queues.counts('queue')).toEqual({ visible: 3, notVisible: 0 });
      expect(stoppedLogger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
        {
          worker: 'queue-consumer',
          queue: queues.names.queue,
          finishedInTime: false,
          released: 0,
          unfinished: 1,
        },
      ]);
      expect(await transactionsOf(db, wallet.id)).toEqual([]);

      await held.release();
      lockHeld = false;
      second.start();
      await waitUntilEmpty(queues, 'queue');
      const [firstMessage] = messages;
      const runsOfFirst = await pollUntil('both runs of the first message over', async () => {
        const runs = harness.logger
          .withMessage('wager transaction handled')
          .filter((line) => line.fields.messageId === firstMessage?.messageId);
        return runs.length === 2 ? runs : undefined;
      });
      await pollUntil('three messages applied', async () => {
        const transactions = await transactionsOf(db, wallet.id);
        return transactions.length === 3 ? true : undefined;
      });
      // Written once each delete is answered.
      await pollUntil(
        'three messages handled by the second consumer',
        async () => harness.logger.withMessage('queue message handled')[2],
      );

      // The run left behind by the first consumer committed; the redelivery found it in the inbox.
      expect(runsOfFirst.map((line) => line.fields.outcome).sort()).toEqual([
        'DUPLICATE_DELIVERY',
        'RESULT',
      ]);
      expect(harness.counter('duplicate_deliveries_total')).toBe(1);
      const transactions = await transactionsOf(db, wallet.id);
      expect(transactions.map((tx) => tx.idempotencyKey).sort()).toEqual(
        messages.map((message) => message.data.idempotencyKey).sort(),
      );
      expect(transactions.every((tx) => tx.status === 'PROCESSED')).toBe(true);
      const debits = (await ledgerOf(db, wallet.id)).filter((entry) =>
        transactions.some((tx) => tx.id === entry.transactionId),
      );
      expect(debits).toHaveLength(3);
      // The late disposition of the first consumer was never applied, and nothing was logged as
      // handled by it.
      expect(stoppedLogger.withMessage('queue message handled')).toEqual([]);
      expect(
        harness.logger.withMessage('queue message handled').map((line) => line.fields.reason),
      ).toEqual(['DUPLICATE_DELIVERY', 'PROCESSED', 'PROCESSED']);
      // The first message was received once by the stopped consumer and given back once: the
      // other loops still polling never received it. The two behind it are handled on their first
      // receive.
      expect(
        harness.logger
          .withMessage('queue message handled')
          .map((line) => [line.fields.messageId, line.fields.receiveCount]),
      ).toEqual(messages.map((message, index) => [message.messageId, index === 0 ? 2 : 1]));
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, wallet.id);
    } finally {
      await first.stop();
      await second.stop();
      if (lockHeld) {
        await held.release();
      }
      await queues.delete();
    }
  });
});
