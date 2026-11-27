import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import type { RetryPendingReferencesReport } from '../../../src/wagering/application/retry-pending-references.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  backendPid,
  bound,
  brl,
  command,
  createHarness,
  createObserver,
  eventsOf,
  FixedClock,
  ledgerOf,
  newWallet,
  storedTransaction,
  type WalletRef,
  waitForLockWaiters,
} from '../wagering-application/support.ts';
import {
  arrive,
  at,
  createWorker,
  expectReconciled,
  report,
  runnerOver,
  signal,
  type Worker,
  waitingCount,
} from './support.ts';

// Two instances of the worker on the same due transaction. The first holds its wallet lock until
// PostgreSQL reports the second blocked behind it (pg_blocking_pids); nothing sleeps.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 30_000;

let db: TestDatabase;
let observer: MikroORM;
/** The connections of the second instance. */
let secondOrm: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
  secondOrm = await MikroORM.init({
    ...buildMikroOrmOptions(db.config),
    contextName: 'second-instance',
  });
});

afterEach(async () => {
  expect(await waitingCount(db)).toBe(0);
});

afterAll(async () => {
  await secondOrm?.close(true);
  await observer?.close(true);
  await db?.drop();
});

interface Race {
  readonly first: RetryPendingReferencesReport;
  readonly second: RetryPendingReferencesReport;
  /** Sessions PostgreSQL showed waiting for a lock while the first instance held the wallet. */
  readonly waitersSeen: number;
  readonly secondWorker: Worker;
}

/**
 * Runs one pass on each instance at `now`. The second starts once the first holds the wallet lock,
 * so both read the transaction as due; the first keeps the lock until the second waits for it.
 */
async function race(now: Date): Promise<Race> {
  const locked = signal();
  let waitersSeen = 0;
  let held = false;
  const firstWorker = createWorker(db, {
    clock: new FixedClock(now),
    wallets: (real): WalletRepository => ({
      ...bound(real),
      lockById: async (id) => {
        const wallet = await real.lockById(id);
        if (!held) {
          held = true;
          locked.resolve();
          waitersSeen = await waitForLockWaiters(observer, 1, await backendPid(db));
        }
        return wallet;
      },
    }),
  });
  const secondWorker = createWorker(db, {
    clock: new FixedClock(now),
    runner: runnerOver(secondOrm),
  });

  const firstPass = firstWorker.worker.runOnce();
  await Promise.race([
    locked.promise,
    firstPass.then(() => {
      throw new Error('the first instance ended its pass before taking the lock');
    }),
  ]);
  const [first, second] = await Promise.all([firstPass, secondWorker.worker.runOnce()]);
  return { first, second, waitersSeen, secondWorker };
}

async function waitingRefund(
  wallet: WalletRef,
  reference: string,
): Promise<{
  refund: WagerTransaction;
  clock: FixedClock;
  arrivals: ReturnType<typeof createHarness>;
}> {
  const clock = new FixedClock(T0);
  const arrivals = createHarness(db, { clock });
  const refund = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: reference,
      money: brl('25.00'),
    }),
  );
  return { refund, clock, arrivals };
}

describe('two instances on the same due transaction', () => {
  it(
    'one settles it and the other, blocked on the wallet, re-reads it and skips: one entry',
    async () => {
      const wallet = await newWallet(db, '100.00');
      const { refund, clock, arrivals } = await waitingRefund(wallet, 'ext-bet-1');
      clock.set(at(T0, 500));
      const placed = await arrive(
        arrivals,
        command(wallet, { externalTransactionId: 'ext-bet-1', money: brl('25.00') }),
      );

      const { first, second, waitersSeen, secondWorker } = await race(at(T0, 1_000));

      expect(waitersSeen).toBeGreaterThanOrEqual(1);
      expect(first).toEqual(report({ examined: 1, processed: 1 }));
      expect(second).toEqual(report({ examined: 1, skipped: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
      });
      const entries = (await ledgerOf(db, wallet.id)).filter(
        (entry) => entry.transactionId === refund.id,
      );
      expect(entries).toHaveLength(1);
      expect((await eventsOf(db, refund.id)).map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      expect(
        secondWorker.logger.lines.map((line) => [
          line.level,
          line.message,
          line.fields.outcome,
          line.fields.status,
        ]),
      ).toEqual([['debug', 'pending reference handled', 'SKIPPED', 'PROCESSED']]);
      expect(secondWorker.metrics.snapshot().counters).toEqual({});
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'one reschedules it and the other finds it no longer due: one attempt counted',
    async () => {
      const wallet = await newWallet(db, '100.00');
      const { refund, clock, arrivals } = await waitingRefund(wallet, 'ext-bet-2');

      const { first, second, waitersSeen, secondWorker } = await race(at(T0, 1_000));

      expect(waitersSeen).toBeGreaterThanOrEqual(1);
      expect(first).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(second).toEqual(report({ examined: 1, skipped: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 1,
        nextAttemptAt: at(T0, 3_000).toISOString(),
      });
      expect(
        secondWorker.logger.lines.map((line) => [
          line.message,
          line.fields.outcome,
          line.fields.status,
          line.fields.attempts,
        ]),
      ).toEqual([['pending reference handled', 'SKIPPED', 'PENDING_REFERENCE', 1]]);

      // The reference arrives and the next retry settles it, so nothing is left waiting.
      clock.set(at(T0, 2_000));
      await arrive(
        arrivals,
        command(wallet, { externalTransactionId: 'ext-bet-2', money: brl('25.00') }),
      );
      const settle = createWorker(db, { clock: new FixedClock(at(T0, 3_000)) });
      expect(await settle.worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});
