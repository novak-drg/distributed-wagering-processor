import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import { blockedBy } from '../support/wallet-lock.ts';
import {
  createObserver,
  inboxRow,
  newWallet,
  transactionsOf,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  createConsumerHarness,
  expectInvariant,
  holdWalletLock,
  waitForBlockedBy,
  waitUntilEmpty,
} from './support.ts';

// A message that waits for its wallet holds only the loop that handles it. The test holds one
// wallet's row lock from a session of its own, with a lock timeout that outlasts every wait below;
// once the consumer's transaction for that wallet waits on the row, messages for other wallets are
// sent, and they are applied while that transaction still waits. PostgreSQL shows the wait.

setDefaultTimeout(60_000);

/** Longer than every wait of the test, so the held message waits until the test lets go. */
const LOCK_TIMEOUT_MS = 20_000;
/** Half the lock timeout: the free messages are applied within it, or the test fails. */
const FREE_APPLIED_TIMEOUT_MS = 10_000;
const FREE_WALLETS = 4;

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

describe('a message that waits for its wallet', () => {
  it('leaves the other loops to apply the messages of other wallets meanwhile', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues, {
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      statementTimeoutMs: 30_000,
    });
    const consumer = harness.consumer();
    const heldWallet = await newWallet(db);
    const held = await holdWalletLock(observer, heldWallet.id);
    let lockHeld = true;
    try {
      const waiting = wagerMessage(heldWallet);
      await queues.send(JSON.stringify(waiting), { groupId: heldWallet.id });

      consumer.start();
      await waitForBlockedBy(observer, held.pid);

      // Sent only now: each needs a receive of its own while the held message is being handled.
      const free: WalletRef[] = [];
      for (let index = 0; index < FREE_WALLETS; index += 1) {
        const wallet = await newWallet(db);
        free.push(wallet);
        await queues.send(JSON.stringify(wagerMessage(wallet)), { groupId: wallet.id });
      }
      await pollUntil(
        'every free message applied',
        async () => {
          for (const wallet of free) {
            const transactions = await transactionsOf(db, wallet.id);
            if (transactions.length !== 1 || transactions[0]?.status !== 'PROCESSED') {
              return undefined;
            }
          }
          return true;
        },
        { timeoutMs: FREE_APPLIED_TIMEOUT_MS, intervalMs: 50 },
      );

      // The held message is still waiting on its row, and was never answered.
      expect(await blockedBy(observer, held.pid)).toBe(true);
      expect(await inboxRow(db, waiting.messageId)).toBeUndefined();
      expect(
        harness.logger
          .withMessage('queue message handled')
          .filter((line) => line.fields.messageId === waiting.messageId),
      ).toEqual([]);

      await held.release();
      lockHeld = false;
      await waitUntilEmpty(queues, 'queue');
      await pollUntil('the held message applied', async () => {
        const transactions = await transactionsOf(db, heldWallet.id);
        return transactions[0]?.status === 'PROCESSED' ? true : undefined;
      });
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      for (const wallet of [heldWallet, ...free]) {
        await expectInvariant(db, harness, wallet.id);
      }
    } finally {
      await consumer.stop();
      if (lockHeld) {
        await held.release();
      }
      await queues.delete();
    }
  });
});
