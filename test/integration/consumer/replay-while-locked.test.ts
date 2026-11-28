import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues } from '../support/queues.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createObserver,
  inboxRow,
  ledgerOf,
  newWallet,
  transactionsOf,
  walletState,
} from '../wagering-application/support.ts';
import {
  createConsumerHarness,
  expectInvariant,
  type HeldLock,
  holdWalletLock,
  waitUntilEmpty,
} from './support.ts';

// Balances these tests expect: no log line may hold them.
markSensitiveAmount('75.00');

// Section 9 on the queue: a new message (another messageId) carrying the key of a transaction
// already processed is a replay. It is answered and acked while another session holds the wallet
// row locked; PostgreSQL is asked whether the consumer ever waited on that lock. Nothing sleeps.

setDefaultTimeout(60_000);

const LOCK_NOT_AVAILABLE = '55P03';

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

/** Whether PostgreSQL shows a session of this database blocked by `holder`. */
async function blockedBy(holder: number): Promise<boolean> {
  const rows = await observer.em.fork().execute<{ pid: number }[]>(
    `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ?::integer = ANY(pg_blocking_pids(pid))`,
    [holder],
  );
  return rows.length > 0;
}

/** The lock state of the wallet row as another session finds it, without waiting. */
async function lockState(walletId: string): Promise<string> {
  try {
    await observer.em
      .fork()
      .execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}

describe('a new message with the key of a processed transaction, the wallet lock held', () => {
  it('is answered as a replay, recorded in the inbox and acked while the lock stays held', async () => {
    const queues = await createTestQueues();
    const harness = createConsumerHarness(db, queues);
    const consumer = harness.consumer();
    let holder: HeldLock | undefined;
    try {
      const wallet = await newWallet(db, '100.00');
      const first = wagerMessage(wallet);
      await queues.send(JSON.stringify(first), {
        groupId: wallet.id,
        correlationId: 'correlation-replay-first',
      });
      consumer.start();
      await waitUntilEmpty(queues, 'queue');
      const [original] = await transactionsOf(db, wallet.id);
      if (original === undefined) {
        throw new Error('the first message recorded no transaction');
      }
      expect(original.status).toBe('PROCESSED');

      holder = await holdWalletLock(observer, wallet.id);
      const holderPid = holder.pid;
      // Another messageId, the same data: the same key and the same payload hash.
      const resent = wagerMessage(wallet, { data: first.data });
      const brokerMessageId = await queues.send(JSON.stringify(resent), {
        groupId: wallet.id,
        correlationId: 'correlation-replay-resent',
      });
      const handledResent = () =>
        harness.logger
          .withMessage('queue message handled')
          .find((line) => line.fields.messageId === resent.messageId);
      const seen = await pollUntil(
        `the resent message handled, or a session blocked by backend ${holderPid}`,
        async () => {
          if (handledResent() !== undefined) {
            return 'handled';
          }
          return (await blockedBy(holderPid)) ? 'waited for the wallet lock' : undefined;
        },
        { timeoutMs: 20_000, intervalMs: 5 },
      );
      expect(seen).toBe('handled');
      // Acked: deleted from the queue, still under the held lock.
      await waitUntilEmpty(queues, 'queue');
      expect(await lockState(wallet.id)).toBe(LOCK_NOT_AVAILABLE);
      await holder.release();

      expect(handledResent()?.fields).toMatchObject({
        brokerMessageId,
        messageId: resent.messageId,
        disposition: 'ACK',
        reason: 'PROCESSED',
      });
      const useCaseLine = harness.logger
        .withMessage('wager transaction handled')
        .find((line) => line.fields.messageId === resent.messageId);
      expect(useCaseLine?.fields).toMatchObject({
        transactionId: original.id,
        outcome: 'RESULT',
        status: 'PROCESSED',
        idempotentReplay: true,
      });
      expect(
        harness.counter('wager_transactions_total', { status: 'PROCESSED', replay: 'true' }),
      ).toBe(1);
      expect((await inboxRow(db, resent.messageId))?.processedAt).not.toBeNull();
      expect((await transactionsOf(db, wallet.id)).map((tx) => tx.id)).toEqual([original.id]);
      const debits = (await ledgerOf(db, wallet.id)).filter((entry) => entry.direction === 'DEBIT');
      expect(debits).toHaveLength(1);
      expect(await walletState(db, wallet.id)).toEqual({ balance: '75.00', version: 2 });
      expect(await queues.counts('dlq')).toEqual({ visible: 0, notVisible: 0 });
      await expectInvariant(db, harness, wallet.id);
    } finally {
      // Released before the stop, so a run still waiting for the lock can finish.
      await holder?.release();
      await consumer.stop();
      await queues.delete();
    }
  });
});
