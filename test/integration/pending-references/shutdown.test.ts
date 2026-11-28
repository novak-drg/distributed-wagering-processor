import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { PollingLoop } from '../../../src/platform/polling-loop.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { pendingReferencesPass } from '../../../src/workers/workers.module.ts';
import { holdWalletLocks } from '../api/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { pollUntil } from '../support/poll.ts';
import {
  brl,
  command,
  createHarness,
  createObserver,
  FixedClock,
  newWallet,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  arrive,
  at,
  createWorker,
  expectReconciled,
  linesOf,
  report,
  runnerOver,
  waitingCount,
} from './support.ts';

// A stop of the worker's loop while a pass waits for wallets another session holds: the pass ends
// after the candidate in progress instead of waiting out every lock of its batch. Followed through
// the worker's own log lines, never through elapsed time.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const WALLETS = 8;
/** Each candidate waits this long for its wallet before it is put off. */
const LOCK_TIMEOUT_MS = 500;
/** Far less than the whole batch would take (WALLETS × LOCK_TIMEOUT_MS), far more than one candidate. */
const STOP_TIMEOUT_MS = 2_000;
const TIMEOUT_MS = 30_000;

let db: TestDatabase;
let observer: MikroORM;

beforeAll(async () => {
  db = await createTestDatabase();
  observer = await createObserver(db);
});

afterEach(async () => {
  expect(await waitingCount(db)).toBe(0);
});

afterAll(async () => {
  await observer?.close(true);
  await db?.drop();
});

describe('a stop of the worker loop during a pass', () => {
  it(
    'ends the pass after the candidate in progress, within the stop timeout, and leaves the rest due',
    async () => {
      const clock = new FixedClock(T0);
      const arrivals = createHarness(db, { clock });
      const wallets: WalletRef[] = [];
      const refunds: WagerTransaction[] = [];
      for (let index = 0; index < WALLETS; index += 1) {
        const wallet = await newWallet(db, '100.00');
        const betId = `ext-bet-${Bun.randomUUIDv7()}`;
        clock.set(at(T0, index * 10));
        refunds.push(
          await arrive(
            arrivals,
            command(wallet, {
              kind: WagerTransactionKind.Refund,
              referenceExternalTransactionId: betId,
              money: brl('25.00'),
            }),
          ),
        );
        await arrive(
          arrivals,
          command(wallet, { externalTransactionId: betId, money: brl('25.00') }),
        );
        wallets.push(wallet);
      }

      const now = new FixedClock(at(T0, 60_000));
      const { worker, logger } = createWorker(db, {
        clock: now,
        runner: runnerOver(db.orm, LOCK_TIMEOUT_MS),
      });
      const loop = new PollingLoop(
        pendingReferencesPass(worker, 20),
        { name: 'pending-references', idleDelayMs: 1_000, maxFailureDelayMs: 1_000 },
        logger,
      );
      const holder = await holdWalletLocks(
        observer,
        wallets.map(({ id }) => id),
      );
      let finishedInTime: boolean;
      try {
        loop.start();
        await pollUntil(
          'the first candidate put off',
          async () =>
            linesOf(logger, 'pending reference resolution deferred').length >= 1 ? true : undefined,
          { timeoutMs: 20_000, intervalMs: 10 },
        );
        finishedInTime = await loop.stop(STOP_TIMEOUT_MS);
      } finally {
        await holder.release();
      }

      expect(finishedInTime).toBe(true);
      // The one put off when the stop came and, at most, the one in progress then.
      expect(linesOf(logger, 'pending reference resolution deferred').length).toBeLessThanOrEqual(
        2,
      );
      expect(linesOf(logger, 'worker pass failed')).toEqual([]);
      expect(linesOf(logger, 'worker stopped')).toEqual([
        expect.objectContaining({ fields: expect.objectContaining({ finishedInTime: true }) }),
      ]);

      // Nothing was written: the next pass settles them all.
      expect(await createWorker(db, { clock: now }).worker.runOnce()).toEqual(
        report({ examined: WALLETS, processed: WALLETS }),
      );
      for (const wallet of wallets) {
        await expectReconciled(db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});
