import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import {
  PendingReferencesStalledError,
  type RetryPendingReferencesReport,
} from '../../../src/wagering/application/retry-pending-references.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import { holdWalletLocks } from '../api/support.ts';
import { waitForBlockedBy } from '../consumer/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  brl,
  command,
  createHarness,
  createObserver,
  FixedClock,
  ledgerOf,
  newWallet,
  storedTransaction,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  arrive,
  at,
  counter,
  createWorker,
  EMPTY_REPORT,
  expectReconciled,
  holdWalletLock,
  linesOf,
  report,
  runnerOver,
  type Worker,
  waitingCount,
} from './support.ts';

// A wallet another session keeps locked, with more due transactions than one batch in front of the
// due transactions of other wallets, all of them with their reference already arrived. Nothing is
// written for the locked wallet, so its rows stay due and first in line: the other wallets must
// still be settled while it stays locked, and it must be settled in order once released. The lock
// wait is 200 ms instead of 5 s; nothing sleeps.

const T0 = new Date('2026-11-27T12:00:00.000Z');
/** Every transaction of these tests is due by then. */
const NOW = at(T0, 60_000);
const LOCK_TIMEOUT_MS = 200;
const BATCH_SIZE = 20;
/** Due transactions of the locked wallet, more than one batch. */
const IN_FRONT = 25;
/** Other wallets, one due transaction each, all due after the locked wallet's. */
const OTHERS = 30;
const TIMEOUT_MS = 60_000;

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

/**
 * `count` REFUNDs of `wallet`, each stored before its BET, then the BETs: all of them wait for a
 * retry that can settle them, due from start + 1 000, one millisecond apart.
 */
async function settleableRefunds(
  wallet: WalletRef,
  count: number,
  start: Date,
): Promise<WagerTransaction[]> {
  const clock = new FixedClock(start);
  const arrivals = createHarness(db, { clock });
  const refunds: WagerTransaction[] = [];
  const betIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const betId = `ext-bet-${Bun.randomUUIDv7()}`;
    clock.set(at(start, index));
    refunds.push(
      await arrive(
        arrivals,
        command(wallet, {
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: betId,
          money: brl('10.00'),
        }),
      ),
    );
    betIds.push(betId);
  }
  clock.set(at(start, count));
  for (const betId of betIds) {
    await arrive(arrivals, command(wallet, { externalTransactionId: betId, money: brl('10.00') }));
  }
  return refunds;
}

/** A wallet with IN_FRONT settleable REFUNDs due from start + 1 000. */
async function crowdedWallet(
  start: Date,
): Promise<{ wallet: WalletRef; refunds: WagerTransaction[] }> {
  const wallet = await newWallet(db, '1000.00');
  return { wallet, refunds: await settleableRefunds(wallet, IN_FRONT, start) };
}

/** OTHERS wallets with one settleable REFUND each, due from start + 1 000. */
async function otherWallets(
  start: Date,
): Promise<{ wallet: WalletRef; refund: WagerTransaction }[]> {
  const others = [];
  for (let index = 0; index < OTHERS; index += 1) {
    const wallet = await newWallet(db, '100.00');
    const [refund] = await settleableRefunds(wallet, 1, at(start, index));
    others.push({ wallet, refund: refund as WagerTransaction });
  }
  return others;
}

/** One instance whose wallet lock waits LOCK_TIMEOUT_MS. */
function instance(): Worker {
  return createWorker(db, {
    clock: new FixedClock(NOW),
    runner: runnerOver(db.orm, LOCK_TIMEOUT_MS),
  });
}

/** One pass; a pass that recorded nothing is shown as STALLED instead of throwing. */
async function pass(worker: Worker): Promise<RetryPendingReferencesReport | 'STALLED'> {
  try {
    return await worker.worker.runOnce();
  } catch (error) {
    if (error instanceof PendingReferencesStalledError) {
      return 'STALLED';
    }
    throw error;
  }
}

async function processedCount(transactions: readonly WagerTransaction[]): Promise<number> {
  let processed = 0;
  for (const { id } of transactions) {
    if ((await storedTransaction(db, id))?.status === 'PROCESSED') {
      processed += 1;
    }
  }
  return processed;
}

/** Each transaction still waits as it was stored: no attempt counted, the same due instant. */
async function expectUntouched(transactions: readonly WagerTransaction[]): Promise<void> {
  for (const tx of transactions) {
    expect(await storedTransaction(db, tx.id)).toMatchObject({
      status: 'PENDING_REFERENCE',
      attempts: 0,
      nextAttemptAt: tx.nextAttemptAt?.toISOString(),
    });
  }
}

/** The REFUNDs of `wallet` were settled once each, in the order they were due. */
async function expectSettledInOrder(
  wallet: WalletRef,
  refunds: readonly WagerTransaction[],
): Promise<void> {
  const ids = refunds.map(({ id }) => id);
  expect(
    (await ledgerOf(db, wallet.id))
      .map((entry) => entry.transactionId)
      .filter((id) => ids.includes(id)),
  ).toEqual(ids);
  await expectReconciled(db, wallet.id);
}

function deferredIds(worker: Worker): unknown[] {
  return linesOf(worker.logger, 'pending reference resolution deferred').map(
    (line) => line.fields.transactionId,
  );
}

describe('a wallet locked elsewhere with more due transactions than a batch in front', () => {
  it(
    'does not hold back the other wallets: they are settled while it stays locked, and its lock is waited for once',
    async () => {
      const crowded = await crowdedWallet(T0);
      const others = await otherWallets(at(T0, 100));
      const worker = instance();

      const holder = await holdWalletLock(observer, crowded.wallet.id);
      let whileLocked: (RetryPendingReferencesReport | 'STALLED')[];
      try {
        whileLocked = [await pass(worker), await pass(worker), await pass(worker)];
        expect(await processedCount(others.map(({ refund }) => refund))).toBe(OTHERS);
        await expectUntouched(crowded.refunds);
      } finally {
        await holder.release();
      }

      // The first pass waits for the locked wallet once, for its oldest transaction, and settles
      // the wallets behind it in the same batch; the next ones leave the locked wallet out.
      expect(whileLocked).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE - 1 }),
        report({ examined: OTHERS - (BATCH_SIZE - 1), processed: OTHERS - (BATCH_SIZE - 1) }),
        EMPTY_REPORT,
      ]);
      expect(deferredIds(worker)).toEqual([crowded.refunds[0]?.id]);
      expect(counter(worker.metrics, 'transient_failures_total', { reason: 'LOCK_TIMEOUT' })).toBe(
        1,
      );

      // Released: the next pass reads it again at once, and settles it oldest first.
      expect([await pass(worker), await pass(worker)]).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE }),
        report({ examined: IN_FRONT - BATCH_SIZE, processed: IN_FRONT - BATCH_SIZE }),
      ]);
      await expectSettledInOrder(crowded.wallet, crowded.refunds);
      for (const { wallet, refund } of others) {
        await expectSettledInOrder(wallet, [refund]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'does not hold back the other wallets when two such wallets are locked',
    async () => {
      const first = await crowdedWallet(T0);
      const second = await crowdedWallet(at(T0, 50));
      const others = await otherWallets(at(T0, 100));
      const worker = instance();

      const holder = await holdWalletLocks(observer, [first.wallet.id, second.wallet.id]);
      let whileLocked: (RetryPendingReferencesReport | 'STALLED')[];
      try {
        whileLocked = [await pass(worker), await pass(worker), await pass(worker)];
        expect(await processedCount(others.map(({ refund }) => refund))).toBe(OTHERS);
        await expectUntouched([...first.refunds, ...second.refunds]);
      } finally {
        await holder.release();
      }

      expect(whileLocked).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE - 2 }),
        report({ examined: OTHERS - (BATCH_SIZE - 2), processed: OTHERS - (BATCH_SIZE - 2) }),
        EMPTY_REPORT,
      ]);
      expect(deferredIds(worker)).toEqual([first.refunds[0]?.id, second.refunds[0]?.id]);

      // Released: the two wallets take turns in each batch, each one oldest first.
      expect([await pass(worker), await pass(worker), await pass(worker)]).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE }),
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE }),
        report({
          examined: 2 * IN_FRONT - 2 * BATCH_SIZE,
          processed: 2 * IN_FRONT - 2 * BATCH_SIZE,
        }),
      ]);
      await expectSettledInOrder(first.wallet, first.refunds);
      await expectSettledInOrder(second.wallet, second.refunds);
      for (const { wallet, refund } of others) {
        await expectSettledInOrder(wallet, [refund]);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'settles a WIN and the ROLLBACK that waited for it, of another wallet, in order in the same pass',
    async () => {
      const crowded = await crowdedWallet(T0);
      const chainWallet = await newWallet(db, '100.00');
      const clock = new FixedClock(at(T0, 200));
      const arrivals = createHarness(db, { clock });
      const betId = `ext-bet-${Bun.randomUUIDv7()}`;
      const winId = `ext-win-${Bun.randomUUIDv7()}`;
      const win = await arrive(
        arrivals,
        command(chainWallet, {
          kind: WagerTransactionKind.Win,
          externalTransactionId: winId,
          referenceExternalTransactionId: betId,
          money: brl('10.00'),
        }),
      );
      clock.set(at(T0, 210));
      const rollback = await arrive(
        arrivals,
        command(chainWallet, {
          kind: WagerTransactionKind.Rollback,
          referenceExternalTransactionId: winId,
          money: brl('10.00'),
        }),
      );
      clock.set(at(T0, 300));
      const placed = await arrive(
        arrivals,
        command(chainWallet, { externalTransactionId: betId, money: brl('25.00') }),
      );
      expect([win.status, rollback.status]).toEqual([
        WagerTransactionStatus.PendingReference,
        WagerTransactionStatus.PendingReference,
      ]);
      const worker = instance();

      const holder = await holdWalletLock(observer, crowded.wallet.id);
      let whileLocked: RetryPendingReferencesReport | 'STALLED';
      try {
        whileLocked = await pass(worker);
        await expectUntouched(crowded.refunds);
      } finally {
        await holder.release();
      }

      // The oldest of the locked wallet is put off; the WIN is settled, then the ROLLBACK finds it
      // PROCESSED and undoes it.
      expect(whileLocked).toEqual(report({ examined: 3, processed: 2 }));
      expect(await storedTransaction(db, win.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
      });
      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PROCESSED',
        failureCode: null,
        referenceTransactionId: win.id,
      });
      expect(
        (await ledgerOf(db, chainWallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [placed.id, 'DEBIT'],
        [win.id, 'CREDIT'],
        [rollback.id, 'DEBIT'],
      ]);
      await expectReconciled(db, chainWallet.id);

      expect([await pass(worker), await pass(worker)]).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE }),
        report({ examined: IN_FRONT - BATCH_SIZE, processed: IN_FRONT - BATCH_SIZE }),
      ]);
      await expectSettledInOrder(crowded.wallet, crowded.refunds);
    },
    TIMEOUT_MS,
  );
});

describe('two instances while one of them waits for the locked wallet', () => {
  let secondOrm: MikroORM;

  beforeAll(async () => {
    secondOrm = await MikroORM.init({
      ...buildMikroOrmOptions(db.config),
      contextName: 'second-instance',
    });
  });

  afterAll(async () => {
    await secondOrm?.close(true);
  });

  it(
    'the other one settles the other wallets meanwhile, skipping the candidate the first one holds',
    async () => {
      const crowded = await crowdedWallet(T0);
      const others = await otherWallets(at(T0, 100));
      // Waits for the wallet longer than the second instance needs for its passes.
      const first = createWorker(db, {
        clock: new FixedClock(NOW),
        runner: runnerOver(db.orm, 10_000),
      });
      const second = createWorker(db, {
        clock: new FixedClock(NOW),
        runner: runnerOver(secondOrm, LOCK_TIMEOUT_MS),
      });

      const holder = await holdWalletLock(observer, crowded.wallet.id);
      let firstPass: Promise<RetryPendingReferencesReport | 'STALLED'> | undefined;
      let secondPasses: (RetryPendingReferencesReport | 'STALLED')[];
      try {
        // The first instance holds the claim of the oldest transaction of the locked wallet and
        // waits for that wallet.
        firstPass = pass(first);
        await waitForBlockedBy(observer, holder.pid);
        secondPasses = [await pass(second), await pass(second)];
        expect(await processedCount(others.map(({ refund }) => refund))).toBe(OTHERS);
      } finally {
        await holder.release();
      }

      // The second instance skips the held candidate, and with it the rest of that wallet, at once.
      expect(secondPasses).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE - 1, skipped: 1 }),
        report({
          examined: OTHERS - (BATCH_SIZE - 1) + 1,
          processed: OTHERS - (BATCH_SIZE - 1),
          skipped: 1,
        }),
      ]);
      expect(deferredIds(second)).toEqual([]);
      // Once released, the first one settles the transaction it waited for, then finds the rest of
      // its batch settled by the second one.
      expect(await firstPass).toEqual(
        report({ examined: BATCH_SIZE, processed: 1, skipped: BATCH_SIZE - 1 }),
      );

      expect([await pass(first), await pass(first)]).toEqual([
        report({ examined: BATCH_SIZE, processed: BATCH_SIZE }),
        report({ examined: IN_FRONT - 1 - BATCH_SIZE, processed: IN_FRONT - 1 - BATCH_SIZE }),
      ]);
      await expectSettledInOrder(crowded.wallet, crowded.refunds);
      for (const { wallet, refund } of others) {
        await expectSettledInOrder(wallet, [refund]);
      }
    },
    TIMEOUT_MS,
  );
});
