import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { waitForBlockedBy } from '../consumer/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  bound,
  brl,
  command,
  createHarness,
  createObserver,
  expectEveryWalletIntact,
  FixedClock,
  ledgerOf,
  newWallet,
  storedTransaction,
} from '../wagering-application/support.ts';
import { arrive, at, createWorker, holdWalletLock, report } from './support.ts';

// The order in which one pass of the reference worker reads and decides. The partial index on
// next_attempt_at already hands the rows out oldest first, so the read of these tests turns index
// scans off: only the ORDER BY of the statement can give the order then. Nothing sleeps: the lock
// wait is proven by pg_blocking_pids.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 30_000;

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterAll(async () => {
  await db?.drop();
});

/** The repository, with the due read planned without any index, so the heap order shows. */
function withoutIndexScans(
  runner: MikroOrmTransactionRunner,
): (real: WagerTransactionRepository) => WagerTransactionRepository {
  return (real) => ({
    ...bound(real),
    findDuePendingReferences: async (now, limit) => {
      const em = runner.transactionalEntityManager();
      await em.execute('SET LOCAL enable_indexscan = off');
      await em.execute('SET LOCAL enable_bitmapscan = off');
      await em.execute('SET LOCAL enable_indexonlyscan = off');
      return real.findDuePendingReferences(now, limit);
    },
  });
}

describe('one pass of the reference worker', () => {
  it(
    'resolves the transaction due first before one that waits for it, whatever the order of the rows',
    async () => {
      const clock = new FixedClock(T0);
      const wallet = await newWallet(db, '100.00');
      const arrivals = createHarness(db, { clock });
      const betId = `ext-bet-${Bun.randomUUIDv7()}`;
      const refundId = `ext-refund-${Bun.randomUUIDv7()}`;
      // Stored first, due last: a ROLLBACK of the REFUND, which does not exist yet.
      clock.set(at(T0, 10_000));
      const rollback = await arrive(
        arrivals,
        command(wallet, {
          kind: WagerTransactionKind.Rollback,
          referenceExternalTransactionId: refundId,
          money: brl('25.00'),
        }),
      );
      // Stored second, due first: the REFUND of a BET that does not exist yet.
      clock.set(T0);
      const refund = await arrive(
        arrivals,
        command(wallet, {
          externalTransactionId: refundId,
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: betId,
          money: brl('25.00'),
        }),
      );
      const bet = await arrive(
        arrivals,
        command(wallet, { externalTransactionId: betId, money: brl('25.00') }),
      );
      expect([rollback.status, refund.status, bet.status]).toEqual([
        WagerTransactionStatus.PendingReference,
        WagerTransactionStatus.PendingReference,
        WagerTransactionStatus.Processed,
      ]);
      expect(refund.nextAttemptAt?.getTime()).toBeLessThan(rollback.nextAttemptAt?.getTime() ?? 0);

      clock.set(at(T0, 60_000));
      const { worker } = createWorker(db, {
        clock,
        transactions: withoutIndexScans(db.runner),
      });

      // The REFUND is settled first, so the ROLLBACK finds it PROCESSED in the same pass.
      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 2 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({ status: 'PROCESSED' });
      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PROCESSED',
        attempts: 0,
      });
      expect((await ledgerOf(db, wallet.id)).map((entry) => entry.transactionId).slice(-3)).toEqual(
        [bet.id, refund.id, rollback.id],
      );
    },
    TIMEOUT_MS,
  );

  it(
    'reads the instant of a resolution after it holds the wallet lock',
    async () => {
      const clock = new FixedClock(T0);
      const wallet = await newWallet(db, '100.00');
      const arrivals = createHarness(db, { clock });
      const betId = `ext-bet-${Bun.randomUUIDv7()}`;
      const refund = await arrive(
        arrivals,
        command(wallet, {
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: betId,
          money: brl('25.00'),
        }),
      );
      await arrive(
        arrivals,
        command(wallet, { externalTransactionId: betId, money: brl('25.00') }),
      );
      const observer = await createObserver(db);
      try {
        const lockedAt = at(T0, 5_000);
        const grantedAt = at(T0, 9_000);
        clock.set(lockedAt);
        const { worker } = createWorker(db, { clock });
        const held = await holdWalletLock(observer, wallet.id);
        let running: ReturnType<typeof worker.runOnce> | undefined;
        try {
          running = worker.runOnce();
          // The resolution waits for the lock; the clock moves while it waits.
          await waitForBlockedBy(observer, held.pid);
          clock.set(grantedAt);
        } finally {
          await held.release();
        }

        expect(await running).toEqual(report({ examined: 1, processed: 1 }));
        expect(await storedTransaction(db, refund.id)).toMatchObject({
          status: 'PROCESSED',
          processedAt: grantedAt.toISOString(),
        });
      } finally {
        await observer.close(true);
      }
    },
    TIMEOUT_MS,
  );

  it('keeps balance equal to the sum of the ledger on every wallet of the file', async () => {
    expect(await expectEveryWalletIntact(db)).toBe(2);
  });
});
