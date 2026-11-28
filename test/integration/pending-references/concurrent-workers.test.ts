import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import type { RetryPendingReferencesReport } from '../../../src/wagering/application/retry-pending-references.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from '../../../src/wagering/infrastructure/persistence/mikro-orm-wager-transaction.repository.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { insertTransaction } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import {
  bound,
  brl,
  command,
  createHarness,
  createObserver,
  eventsOf,
  FixedClock,
  gate,
  ledgerOf,
  newWallet,
  storedTransaction,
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
  signal,
  type Worker,
  waitingChain,
  waitingCount,
} from './support.ts';

// Instances of the worker over the same due transactions, each on connections of its own. Each
// claims a waiting row (FOR NO KEY UPDATE SKIP LOCKED) before it locks the wallet: an instance that
// finds a row claimed skips it at once. One instance holds a candidate until the other has ended
// its whole pass, which it could not do if it waited for that wallet; nothing sleeps.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 30_000;
const RACERS = 'pending-references-racers';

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

interface HeldPass {
  /** The pass of the first instance, which ends once released. */
  readonly pass: Promise<RetryPendingReferencesReport>;
  readonly worker: Worker;
  release(): void;
}

/**
 * Starts a pass of a first instance at `now` and returns once it holds the claim of a candidate of
 * `walletId` and that wallet's lock, which it keeps until release().
 */
async function holdingPass(now: Date, walletId: string): Promise<HeldPass> {
  const locked = signal();
  const release = signal();
  let held = false;
  const worker = createWorker(db, {
    clock: new FixedClock(now),
    wallets: (real): WalletRepository => ({
      ...bound(real),
      lockById: async (id) => {
        const wallet = await real.lockById(id);
        if (id === walletId && !held) {
          held = true;
          locked.resolve();
          await release.promise;
        }
        return wallet;
      },
    }),
  });
  const pass = worker.worker.runOnce();
  await Promise.race([
    locked.promise,
    pass.then(() => {
      throw new Error('the first instance ended its pass before taking the lock');
    }),
  ]);
  return { pass, worker, release: release.resolve };
}

/** A pass of a second instance, on its own connections, while the first one holds a candidate. */
async function passWhileHeld(
  held: HeldPass,
  now: Date,
): Promise<[Worker, RetryPendingReferencesReport]> {
  const second = createWorker(db, { clock: new FixedClock(now), runner: runnerOver(secondOrm) });
  try {
    return [second, await second.worker.runOnce()];
  } finally {
    held.release();
  }
}

async function waitingRefund(wallet: WalletRef, reference: string, offsetMs = 0) {
  const clock = new FixedClock(at(T0, offsetMs));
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

/** The level, transaction, outcome and status of every resolution line of a worker, in order. */
function outcomesOf(worker: Worker): unknown[][] {
  return linesOf(worker.logger, 'pending reference handled').map((line) => [
    line.level,
    line.fields.transactionId,
    line.fields.outcome,
    line.fields.status,
  ]);
}

describe('two instances on the same due transaction', () => {
  it(
    'one settles it and the other skips it without waiting for its wallet: one entry',
    async () => {
      const wallet = await newWallet(db, '100.00');
      const { refund, clock, arrivals } = await waitingRefund(wallet, 'ext-bet-1');
      clock.set(at(T0, 500));
      const placed = await arrive(
        arrivals,
        command(wallet, { externalTransactionId: 'ext-bet-1', money: brl('25.00') }),
      );

      const held = await holdingPass(at(T0, 1_000), wallet.id);
      const [second, secondReport] = await passWhileHeld(held, at(T0, 1_000));
      const first = await held.pass;

      expect(secondReport).toEqual(report({ examined: 1, skipped: 1 }));
      // Skipped on the claim: what it logs is the transaction as the pass read it.
      expect(outcomesOf(second)).toEqual([['debug', refund.id, 'SKIPPED', 'PENDING_REFERENCE']]);
      expect(second.metrics.snapshot().counters).toEqual({});
      expect(first).toEqual(report({ examined: 1, processed: 1 }));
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
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'one reschedules it and the other skips it without waiting for its wallet: one attempt counted',
    async () => {
      const wallet = await newWallet(db, '100.00');
      const { refund, clock, arrivals } = await waitingRefund(wallet, 'ext-bet-2');

      const held = await holdingPass(at(T0, 1_000), wallet.id);
      const [second, secondReport] = await passWhileHeld(held, at(T0, 1_000));
      const first = await held.pass;

      expect(secondReport).toEqual(report({ examined: 1, skipped: 1 }));
      expect(second.metrics.snapshot().counters).toEqual({});
      expect(first).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 1,
        nextAttemptAt: at(T0, 3_000).toISOString(),
      });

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

describe('two instances over a backlog of several wallets', () => {
  it(
    'while one holds a candidate, the other settles the rest of its pass without waiting for that wallet',
    async () => {
      const wallets = [
        await newWallet(db, '100.00'),
        await newWallet(db, '100.00'),
        await newWallet(db, '100.00'),
      ];
      const refunds: WagerTransaction[] = [];
      for (const [index, wallet] of wallets.entries()) {
        const { refund, clock, arrivals } = await waitingRefund(
          wallet,
          `ext-bet-3-${index}`,
          index * 10,
        );
        refunds.push(refund);
        clock.set(at(T0, 500));
        await arrive(
          arrivals,
          command(wallet, { externalTransactionId: `ext-bet-3-${index}`, money: brl('25.00') }),
        );
      }
      const [heldRefund, ...others] = refunds as [WagerTransaction, ...WagerTransaction[]];
      const [heldWallet] = wallets as [WalletRef, ...WalletRef[]];

      // The oldest candidate is the held one: the second instance meets it first.
      const held = await holdingPass(at(T0, 1_020), heldWallet.id);
      const [second, secondReport] = await passWhileHeld(held, at(T0, 1_020));
      const first = await held.pass;

      expect(secondReport).toEqual(report({ examined: 3, processed: 2, skipped: 1 }));
      expect(outcomesOf(second)).toEqual([
        ['debug', heldRefund.id, 'SKIPPED', 'PENDING_REFERENCE'],
        ...others.map((refund) => ['info', refund.id, 'PROCESSED', 'PROCESSED']),
      ]);
      // No lock wait ran out, because none started.
      expect(second.metrics.snapshot().counters).toEqual({
        'pending_references_resolved_total{status="PROCESSED"}': 2,
      });
      // The first one settles its candidate, then finds the others no longer waiting.
      expect(first).toEqual(report({ examined: 3, processed: 1, skipped: 2 }));
      expect(outcomesOf(held.worker)).toEqual([
        ['info', heldRefund.id, 'PROCESSED', 'PROCESSED'],
        ...others.map((refund) => ['debug', refund.id, 'SKIPPED', 'PENDING_REFERENCE']),
      ]);
      for (const [index, refund] of refunds.entries()) {
        expect(await storedTransaction(db, refund.id)).toMatchObject({ status: 'PROCESSED' });
        const wallet = wallets[index] as WalletRef;
        expect(
          (await ledgerOf(db, wallet.id)).filter((entry) => entry.transactionId === refund.id),
        ).toHaveLength(1);
        await expectReconciled(db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );
});

describe('two instances over a chain within one wallet', () => {
  it(
    'a later transaction of the wallet waits while the other instance holds an earlier one, so the chain resolves in order',
    async () => {
      const { wallet, win, rollback, other, otherWallet } = await waitingChain(db, T0);
      const now = at(T0, 3_010);

      // The first instance stops between its claim of the WIN and its wallet lock.
      const paused = signal();
      const release = signal();
      let pausedOnce = false;
      const first = createWorker(db, {
        clock: new FixedClock(now),
        maxAttempts: 1,
        wallets: (real): WalletRepository => ({
          ...bound(real),
          lockById: async (id) => {
            if (!pausedOnce) {
              pausedOnce = true;
              paused.resolve();
              await release.promise;
            }
            return real.lockById(id);
          },
        }),
      });
      const firstPass = first.worker.runOnce();
      await Promise.race([
        paused.promise,
        firstPass.then(() => {
          throw new Error('the first instance ended its pass before its wallet lock');
        }),
      ]);
      let secondReport: RetryPendingReferencesReport;
      let second: Worker;
      try {
        second = createWorker(db, {
          clock: new FixedClock(now),
          runner: runnerOver(secondOrm),
          maxAttempts: 1,
        });
        secondReport = await second.worker.runOnce();
      } finally {
        release.resolve();
      }
      const firstReport = await firstPass;

      // The second one skips the WIN, leaves the ROLLBACK of the same wallet alone and settles
      // the other wallet; the first one then settles the WIN and the ROLLBACK, in that order.
      expect(secondReport).toEqual(report({ examined: 2, processed: 1, skipped: 1 }));
      expect(outcomesOf(second)).toEqual([
        ['debug', win.id, 'SKIPPED', 'PENDING_REFERENCE'],
        ['info', other.id, 'PROCESSED', 'PROCESSED'],
      ]);
      expect(firstReport).toEqual(report({ examined: 3, processed: 2, skipped: 1 }));
      expect(await storedTransaction(db, win.id)).toMatchObject({ status: 'PROCESSED' });
      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PROCESSED',
        failureCode: null,
        referenceTransactionId: win.id,
      });
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [expect.any(String), 'DEBIT'],
        [win.id, 'CREDIT'],
        [rollback.id, 'DEBIT'],
      ]);
      await expectReconciled(db, wallet.id);
      await expectReconciled(db, otherWallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('three instances over the same backlog', () => {
  it(
    'settle each transaction exactly once between them, and PostgreSQL counts no deadlock',
    async () => {
      const WALLETS = 4;
      const PER_WALLET = 3;
      const wallets: WalletRef[] = [];
      for (let index = 0; index < WALLETS; index += 1) {
        wallets.push(await newWallet(db, '100.00'));
      }
      // Due in turn across the wallets, so consecutive candidates belong to different wallets and
      // the same wallet comes back every WALLETS candidates.
      const refunds: WagerTransaction[] = [];
      for (let round = 0; round < PER_WALLET; round += 1) {
        for (const [index, wallet] of wallets.entries()) {
          const reference = `ext-bet-4-${round}-${index}`;
          const { refund, clock, arrivals } = await waitingRefund(
            wallet,
            reference,
            (round * WALLETS + index) * 10,
          );
          refunds.push(refund);
          clock.set(at(T0, 500));
          await arrive(
            arrivals,
            command(wallet, { externalTransactionId: reference, money: brl('25.00') }),
          );
        }
      }

      const options = buildMikroOrmOptions(db.config);
      const orms: MikroORM[] = [];
      let racers: Worker[] = [];
      const deadlocksBefore = await deadlocks();
      try {
        for (let index = 0; index < 3; index += 1) {
          orms.push(
            await MikroORM.init({
              ...options,
              contextName: `${RACERS}-${index}`,
              driverOptions: { ...options.driverOptions, application_name: RACERS },
            }),
          );
        }
        // Every instance reads the whole backlog before any of them settles one.
        const allRead = gate(orms.length);
        racers = orms.map((orm) => {
          const runner = runnerOver(orm);
          return createWorker(db, {
            clock: new FixedClock(at(T0, 2_000)),
            runner,
            transactions: (real): WagerTransactionRepository => ({
              ...bound(real),
              findDuePendingReferences: async (now, limit) => {
                const due = await real.findDuePendingReferences(now, limit);
                await allRead();
                return due;
              },
            }),
          });
        });

        const reports = await Promise.all(racers.map((racer) => racer.worker.runOnce()));

        // Once an instance meets a candidate another one holds, it leaves the rest of that wallet
        // alone, so it evaluates at most the whole backlog.
        for (const pass of reports) {
          expect(pass).toMatchObject({ rejected: 0, rescheduled: 0, failed: 0 });
          expect(pass.examined).toBeLessThanOrEqual(refunds.length);
          expect(pass.processed + pass.skipped).toBe(pass.examined);
        }
        expect(reports.reduce((sum, pass) => sum + pass.processed, 0)).toBe(refunds.length);
      } finally {
        for (const orm of orms) {
          await orm.close(true);
        }
      }

      // Each transaction settled by exactly one instance, with one entry.
      const settledBy = racers.flatMap((racer) =>
        linesOf(racer.logger, 'pending reference handled')
          .filter((line) => line.fields.outcome === 'PROCESSED')
          .map((line) => String(line.fields.transactionId)),
      );
      expect(settledBy.sort()).toEqual(refunds.map((refund) => refund.id).sort());
      for (const racer of racers) {
        expect(
          Object.keys(racer.metrics.snapshot().counters).filter((series) =>
            series.startsWith('transient_failures_total'),
          ),
        ).toEqual([]);
      }
      for (const wallet of wallets) {
        const entries = await ledgerOf(db, wallet.id);
        // The opening, then a BET and its REFUND for each of the wallet's candidates.
        expect(entries).toHaveLength(1 + 2 * PER_WALLET);
        // Within a wallet, in the order they were due.
        const due = refunds.filter((refund) => refund.walletId === wallet.id).map(({ id }) => id);
        expect(
          entries.map((entry) => entry.transactionId).filter((id) => due.includes(id)),
        ).toEqual(due);
        await expectReconciled(db, wallet.id);
      }

      // A backend flushes its deadlock count when it exits, so the sessions must be gone first.
      await pollUntil(
        'the sessions of the closed instances to end',
        async () => {
          const [row] = await observer.em.fork().execute<{ count: number }[]>(
            `SELECT count(*)::integer AS count FROM pg_stat_activity
              WHERE datname = current_database() AND application_name = ?`,
            [RACERS],
          );
          return row?.count === 0 ? true : undefined;
        },
        { timeoutMs: 10_000, intervalMs: 50 },
      );
      expect(await deadlocks()).toBe(deadlocksBefore);
    },
    TIMEOUT_MS,
  );
});

describe('claimPendingReference', () => {
  const repository = (): MikroOrmWagerTransactionRepository =>
    new MikroOrmWagerTransactionRepository(db.runner);

  /** Claims `id` in a runner transaction that stays open until release(). */
  async function holdClaim(id: string): Promise<{ claimed: boolean; release(): Promise<void> }> {
    const taken = signal();
    const release = signal();
    let claimed = false;
    const holding = db.runner.run(async () => {
      claimed = await repository().claimPendingReference(id);
      taken.resolve();
      await release.promise;
    });
    await Promise.race([
      taken.promise,
      holding.then(() => {
        throw new Error('the claim ended before it was taken');
      }),
    ]);
    return {
      claimed,
      release: async () => {
        release.resolve();
        await holding;
      },
    };
  }

  it('returns false at once for a row another transaction claimed, and true once it is free', async () => {
    const wallet = await newWallet(db, '100.00');
    const { refund } = await waitingRefund(wallet, 'ext-bet-5');

    const held = await holdClaim(refund.id);
    const secondRunner = runnerOver(secondOrm);
    let second: boolean;
    try {
      // SKIP LOCKED never waits; if it did, this would end in LOCK_TIMEOUT instead.
      second = await secondRunner.run(() =>
        new MikroOrmWagerTransactionRepository(secondRunner).claimPendingReference(refund.id),
      );
    } finally {
      await held.release();
    }

    expect(held.claimed).toBe(true);
    expect(second).toBe(false);
    expect(await db.runner.run(() => repository().claimPendingReference(refund.id))).toBe(true);
    await settleAndCheck(wallet, refund, 'ext-bet-5');
  });

  it('lets a foreign key check on the claimed row through: FOR KEY SHARE does not wait for it', async () => {
    const wallet = await newWallet(db, '100.00');
    const { refund } = await waitingRefund(wallet, 'ext-bet-6');

    const held = await holdClaim(refund.id);
    let inserted = false;
    try {
      // A row that references the claimed one, in a transaction that waits for no lock for long
      // and is rolled back: its foreign key check takes FOR KEY SHARE on the claimed row.
      await observer.em
        .fork()
        .transactional(async (em) => {
          await em.execute("SELECT set_config('lock_timeout', '2000', true)");
          await insertTransaction(
            db,
            {
              walletId: wallet.id,
              playerId: wallet.playerId,
              kind: 'LOSS',
              status: 'PROCESSED',
              referenceExternalTransactionId: refund.externalTransactionId,
              referenceTransactionId: refund.id,
            },
            em,
          );
          inserted = true;
          throw new RolledBack();
        })
        .catch((error: unknown) => {
          if (!(error instanceof RolledBack)) {
            throw error;
          }
        });
    } finally {
      await held.release();
    }

    expect(held.claimed).toBe(true);
    expect(inserted).toBe(true);
    await settleAndCheck(wallet, refund, 'ext-bet-6');
  });

  it('returns false for a transaction that no longer waits', async () => {
    const wallet = await newWallet(db, '100.00');
    const { refund } = await waitingRefund(wallet, 'ext-bet-7');
    await settleAndCheck(wallet, refund, 'ext-bet-7');

    expect(await db.runner.run(() => repository().claimPendingReference(refund.id))).toBe(false);
  });
});

class RolledBack extends Error {}

/** The BET `reference` arrives and one pass settles `refund`, so nothing is left waiting. */
async function settleAndCheck(
  wallet: WalletRef,
  refund: WagerTransaction,
  reference: string,
): Promise<void> {
  const clock = new FixedClock(at(T0, 500));
  await arrive(
    createHarness(db, { clock }),
    command(wallet, { externalTransactionId: reference, money: brl('25.00') }),
  );
  const { worker } = createWorker(db, { clock: new FixedClock(at(T0, 1_000)) });
  expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));
  expect(await storedTransaction(db, refund.id)).toMatchObject({ status: 'PROCESSED' });
  await expectReconciled(db, wallet.id);
}

/** Deadlocks PostgreSQL has counted in the test database. */
async function deadlocks(): Promise<number> {
  const [row] = await observer.em.fork().execute<{ deadlocks: number }[]>(
    `SELECT COALESCE(SUM(deadlocks), 0)::integer AS deadlocks
       FROM pg_stat_database WHERE datname = current_database()`,
  );
  return row?.deadlocks ?? -1;
}
