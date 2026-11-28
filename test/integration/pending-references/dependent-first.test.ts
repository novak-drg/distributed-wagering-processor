import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import {
  REFERENCE_RETRY_MAX_ATTEMPTS,
  type RetryPendingReferencesReport,
} from '../../../src/wagering/application/retry-pending-references.contract.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../../src/wagering/domain/wager-transaction-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  bound,
  brl,
  command,
  createHarness,
  FixedClock,
  gate,
  type Harness,
  ledgerOf,
  newWallet,
  storedTransaction,
  type WalletRef,
  walletState,
} from '../wagering-application/support.ts';
import {
  arrive,
  at,
  createWorker,
  EMPTY_REPORT,
  expectReconciled,
  report,
  runnerOver,
  waitingCount,
} from './support.ts';

markSensitiveAmount('75.00');

// A ROLLBACK stored before the WIN it undoes, and the WIN waiting for its BET: the ROLLBACK is due
// first in its wallet, so it is evaluated first. When its limit runs out while the WIN still waits,
// it keeps waiting for the WIN to be decided instead of being rejected as REFERENCE_NOT_FOUND. The
// clock is moved by hand to each due instant; nothing sleeps.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 60_000;
const INSTANCES = 3;

let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
});

afterEach(async () => {
  expect(await waitingCount(db)).toBe(0);
});

afterAll(async () => {
  await db?.drop();
});

interface DependentFirst {
  readonly wallet: WalletRef;
  readonly rollback: WagerTransaction;
  readonly win: WagerTransaction;
  readonly betId: string;
  readonly clock: FixedClock;
  readonly arrivals: Harness;
}

/** The ROLLBACK at start, then its WIN at start + 10, neither reference stored yet. */
async function dependentFirst(start: Date, winOffsetMs = 10): Promise<DependentFirst> {
  const clock = new FixedClock(start);
  const arrivals = createHarness(db, { clock });
  const wallet = await newWallet(db, '100.00');
  const betId = `ext-bet-${Bun.randomUUIDv7()}`;
  const winId = `ext-win-${Bun.randomUUIDv7()}`;
  const rollback = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Rollback,
      referenceExternalTransactionId: winId,
      money: brl('10.00'),
    }),
  );
  clock.set(at(start, winOffsetMs));
  const win = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Win,
      externalTransactionId: winId,
      referenceExternalTransactionId: betId,
      money: brl('10.00'),
    }),
  );
  return { wallet, rollback, win, betId, clock, arrivals };
}

/**
 * The same, each one retried once with a limit of one retry: the ROLLBACK at its last attempt, due
 * at start + 3 000, then the WIN at its last attempt, due at start + 3 010.
 */
async function bothAtTheirLastAttempt(start: Date): Promise<DependentFirst> {
  const chain = await dependentFirst(start);
  for (const offset of [1_000, 1_010]) {
    const { worker } = createWorker(db, {
      clock: new FixedClock(at(start, offset)),
      maxAttempts: 1,
    });
    expect(await worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
  }
  return chain;
}

/** The BET the WIN waits for arrives at start + 2 500. */
async function betArrives({ wallet, betId, clock, arrivals }: DependentFirst, start: Date) {
  clock.set(at(start, 2_500));
  return arrive(arrivals, command(wallet, { externalTransactionId: betId, money: brl('25.00') }));
}

async function expectWinUndone(chain: DependentFirst, placed: WagerTransaction): Promise<void> {
  expect(await storedTransaction(db, chain.win.id)).toMatchObject({
    status: 'PROCESSED',
    referenceTransactionId: placed.id,
  });
  expect(await storedTransaction(db, chain.rollback.id)).toMatchObject({
    status: 'PROCESSED',
    failureCode: null,
    referenceTransactionId: chain.win.id,
  });
  expect(
    (await ledgerOf(db, chain.wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
  ).toEqual([
    [expect.any(String), 'CREDIT'],
    [placed.id, 'DEBIT'],
    [chain.win.id, 'CREDIT'],
    [chain.rollback.id, 'DEBIT'],
  ]);
  expect((await walletState(db, chain.wallet.id)).balance).toBe('75.00');
  await expectReconciled(db, chain.wallet.id);
}

/** The sum of the counts of several reports. */
function total(reports: readonly RetryPendingReferencesReport[]): RetryPendingReferencesReport {
  return reports.reduce((sum, pass) => ({
    examined: sum.examined + pass.examined,
    processed: sum.processed + pass.processed,
    rejected: sum.rejected + pass.rejected,
    rescheduled: sum.rescheduled + pass.rescheduled,
    failed: sum.failed + pass.failed,
    skipped: sum.skipped + pass.skipped,
  }));
}

describe('a ROLLBACK at its limit while the WIN it undoes still waits for its BET', () => {
  it(
    'waits for the WIN instead of being rejected, and undoes it once the WIN is processed',
    async () => {
      const chain = await bothAtTheirLastAttempt(T0);
      const placed = await betArrives(chain, T0);

      // The ROLLBACK comes first: past its limit, it waits again, and the WIN is settled after it.
      const pass = (offset: number) =>
        createWorker(db, { clock: new FixedClock(at(T0, offset)), maxAttempts: 1 }).worker;
      expect(await pass(3_010).runOnce()).toEqual(
        report({ examined: 2, processed: 1, rescheduled: 1 }),
      );
      expect(await storedTransaction(db, chain.rollback.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        failureCode: null,
        attempts: 2,
        nextAttemptAt: at(T0, 7_010).toISOString(),
      });
      expect(await storedTransaction(db, chain.win.id)).toMatchObject({ status: 'PROCESSED' });

      expect(await pass(7_009).runOnce()).toEqual(EMPTY_REPORT);
      expect(await pass(7_010).runOnce()).toEqual(report({ examined: 1, processed: 1 }));
      await expectWinUndone(chain, placed);
    },
    TIMEOUT_MS,
  );

  it(
    'is rejected as REFERENCE_NOT_PROCESSED once the WIN is rejected at its own limit',
    async () => {
      const chain = await bothAtTheirLastAttempt(T0);

      const pass = (offset: number) =>
        createWorker(db, { clock: new FixedClock(at(T0, offset)), maxAttempts: 1 }).worker;
      expect(await pass(3_010).runOnce()).toEqual(
        report({ examined: 2, rejected: 1, rescheduled: 1 }),
      );
      expect(await storedTransaction(db, chain.win.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: 'REFERENCE_NOT_FOUND',
      });
      expect(await pass(7_010).runOnce()).toEqual(report({ examined: 1, rejected: 1 }));
      expect(await storedTransaction(db, chain.rollback.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: 'REFERENCE_NOT_PROCESSED',
        attempts: 2,
      });
      // The opening only: neither moved the balance.
      expect(await ledgerOf(db, chain.wallet.id)).toHaveLength(1);
      expect((await walletState(db, chain.wallet.id)).balance).toBe('100.00');
      await expectReconciled(db, chain.wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'with the service limit, ends decided within a bounded number of passes when the BET never arrives',
    async () => {
      // The WIN arrives ten minutes after the ROLLBACK, so the ROLLBACK runs out of retries about
      // ten minutes before the WIN does.
      const chain = await dependentFirst(T0, 600_000);
      const MAX_PASSES = 40;
      let passes = 0;
      for (; passes < MAX_PASSES; passes += 1) {
        const [next] = await db.sql<{ due: Date | null }>(
          `SELECT min(next_attempt_at) AS due FROM wager_transactions
            WHERE status = 'PENDING_REFERENCE' AND wallet_id = ?`,
          [chain.wallet.id],
        );
        if (next?.due == null) {
          break;
        }
        const { worker } = createWorker(db, {
          clock: new FixedClock(new Date(next.due)),
          maxAttempts: REFERENCE_RETRY_MAX_ATTEMPTS,
        });
        await worker.runOnce();
      }

      expect(passes).toBeLessThan(MAX_PASSES);
      expect(await storedTransaction(db, chain.win.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: 'REFERENCE_NOT_FOUND',
        attempts: REFERENCE_RETRY_MAX_ATTEMPTS,
      });
      const rollback = await storedTransaction(db, chain.rollback.id);
      expect(rollback).toMatchObject({
        status: 'REJECTED',
        failureCode: 'REFERENCE_NOT_PROCESSED',
      });
      // Past its own limit while the WIN waited.
      expect(rollback?.attempts).toBeGreaterThan(REFERENCE_RETRY_MAX_ATTEMPTS);
      await expectReconciled(db, chain.wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('three instances over a ROLLBACK at its limit and the WIN it waits for', () => {
  let orms: MikroORM[] = [];

  beforeAll(async () => {
    const options = buildMikroOrmOptions(db.config);
    orms = [];
    for (let index = 0; index < INSTANCES; index += 1) {
      orms.push(await MikroORM.init({ ...options, contextName: `dependent-first-${index}` }));
    }
  });

  afterAll(async () => {
    for (const orm of orms) {
      await orm.close(true);
    }
  });

  /** One pass of every instance at `now`, each on its own connections, after all of them read. */
  async function concurrentPasses(now: Date): Promise<RetryPendingReferencesReport[]> {
    const allRead = gate(orms.length);
    const racers = orms.map((orm) =>
      createWorker(db, {
        clock: new FixedClock(now),
        runner: runnerOver(orm),
        maxAttempts: 1,
        transactions: (real): WagerTransactionRepository => ({
          ...bound(real),
          findDuePendingReferences: async (at, limit, filter) => {
            const due = await real.findDuePendingReferences(at, limit, filter);
            await allRead();
            return due;
          },
        }),
      }),
    );
    return Promise.all(racers.map((racer) => racer.worker.runOnce()));
  }

  it(
    'wait for the WIN between them, settle each once, and the balance closes',
    async () => {
      const chain = await bothAtTheirLastAttempt(T0);
      const placed = await betArrives(chain, T0);

      const first = await concurrentPasses(at(T0, 3_010));
      expect(total(first)).toMatchObject({ processed: 1, rescheduled: 1, rejected: 0, failed: 0 });
      expect(await storedTransaction(db, chain.rollback.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 2,
        nextAttemptAt: at(T0, 7_010).toISOString(),
      });
      expect(await storedTransaction(db, chain.win.id)).toMatchObject({ status: 'PROCESSED' });

      const second = await concurrentPasses(at(T0, 7_010));
      expect(total(second)).toMatchObject({ processed: 1, rescheduled: 0, rejected: 0, failed: 0 });
      await expectWinUndone(chain, placed);
    },
    TIMEOUT_MS,
  );
});
