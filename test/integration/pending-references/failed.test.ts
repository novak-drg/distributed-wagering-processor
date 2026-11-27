import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { TransientFailureError } from '../../../src/shared/errors.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveText } from '../support/log-hygiene.ts';
import {
  bound,
  brl,
  command,
  createHarness,
  eventsOf,
  expectEveryWalletIntact,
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
  expectNothingSensitive,
  expectReconciled,
  linesOf,
  report,
  waitingCount,
} from './support.ts';

// Settlements that fail with an error a new run would not fix. A trigger created only in this
// file's database refuses to let one transaction become PROCESSED, as a permanent database fault
// would; the other cases replace the wallet lock of one wallet with a failure.

const T0 = new Date('2026-11-27T12:00:00.000Z');
const TIMEOUT_MS = 30_000;
const SECRET = 'secret-value-7731';
markSensitiveText(SECRET, 'this test refuses');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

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

/** From now on, an UPDATE that makes transaction `id` PROCESSED fails with check_violation. */
async function refuseProcessing(id: string): Promise<void> {
  if (!UUID.test(id)) {
    throw new Error('expected a transaction id');
  }
  await db.sql(`CREATE FUNCTION test_refuse_processing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id = '${id}'::uuid AND NEW.status = 'PROCESSED' THEN
    RAISE EXCEPTION 'this test refuses to process the transaction' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;`);
  await db.sql(`CREATE TRIGGER test_refuse_processing
  BEFORE UPDATE ON wager_transactions
  FOR EACH ROW EXECUTE FUNCTION test_refuse_processing();`);
}

/** A REFUND waiting at T0 + offsetMs, and the BET it references arriving right after it. */
async function refundWithItsBet(
  clock: FixedClock,
  wallet: WalletRef,
  offsetMs: number,
): Promise<{ refund: WagerTransaction; placed: WagerTransaction }> {
  const arrivals = createHarness(db, { clock });
  const reference = `ext-bet-${Bun.randomUUIDv7()}`;
  clock.set(at(T0, offsetMs));
  const refund = await arrive(
    arrivals,
    command(wallet, {
      kind: WagerTransactionKind.Refund,
      referenceExternalTransactionId: reference,
      money: brl('25.00'),
    }),
  );
  const placed = await arrive(
    arrivals,
    command(wallet, { externalTransactionId: reference, money: brl('25.00') }),
  );
  return { refund, placed };
}

/** The wallet repository, except that locking `walletId` fails with the next error of `errors`. */
function failingLock(
  walletId: string,
  errors: unknown[],
): (real: WalletRepository) => WalletRepository {
  return (real) => ({
    ...bound(real),
    lockById: async (id) => {
      const error = id === walletId ? errors.shift() : undefined;
      if (error !== undefined) {
        throw error;
      }
      return real.lockById(id);
    },
  });
}

describe('a settlement that fails on every evaluation', () => {
  it(
    'retries with backoff and at the limit marks the transaction FAILED, with no entry and no event',
    async () => {
      const clock = new FixedClock(T0);
      const { worker, metrics, logger } = createWorker(db, { clock });
      const wallet = await newWallet(db, '100.00');
      const { refund } = await refundWithItsBet(clock, wallet, 0);
      await refuseProcessing(refund.id);
      const eventsBefore = await eventsOf(db, refund.id);

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 1,
        nextAttemptAt: at(T0, 3_000).toISOString(),
      });

      clock.set(at(T0, 3_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 2,
        nextAttemptAt: at(T0, 7_000).toISOString(),
      });

      clock.set(at(T0, 7_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, failed: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'FAILED',
        failureCode: 'INFRASTRUCTURE_FAILURE',
        observedBalance: null,
        referenceTransactionId: null,
        attempts: 2,
        nextAttemptAt: null,
        processedAt: at(T0, 7_000).toISOString(),
      });
      // Only the BET moved the balance; FAILED has no event, so the outbox kept what it had.
      expect((await ledgerOf(db, wallet.id)).map((entry) => entry.transactionId)).not.toContain(
        refund.id,
      );
      expect(await eventsOf(db, refund.id)).toEqual(eventsBefore);

      expect(counter(metrics, 'pending_reference_retries_total')).toBe(2);
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'FAILED' })).toBe(1);
      const failures = linesOf(logger, 'pending reference resolution failed');
      expect(failures.map((line) => [line.level, line.fields.step])).toEqual([
        ['error', 'SETTLE'],
        ['error', 'SETTLE'],
        ['error', 'SETTLE'],
      ]);
      for (const line of failures) {
        expect(line.fields).toMatchObject({
          transactionId: refund.id,
          walletId: wallet.id,
          errorName: 'PersistenceError',
          code: '23514',
        });
      }
      expect(
        linesOf(logger, 'pending reference handled').map((line) => [
          line.level,
          line.fields.outcome,
          line.fields.status,
          line.fields.failureCode,
        ]),
      ).toEqual([
        ['info', 'RESCHEDULED', 'PENDING_REFERENCE', undefined],
        ['info', 'RESCHEDULED', 'PENDING_REFERENCE', undefined],
        ['error', 'FAILED', 'FAILED', 'INFRASTRUCTURE_FAILURE'],
      ]);
      expectNothingSensitive(logger, [wallet.playerId, '25.00', 'this test refuses']);
      expect(await storedTransaction(db, refund.id)).toMatchObject({ status: 'FAILED' });
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('a recovery that fails too', () => {
  it(
    'leaves the transaction due and goes on with the next one',
    async () => {
      const clock = new FixedClock(T0);
      const broken = await newWallet(db, '100.00');
      const healthy = await newWallet(db, '100.00');
      const first = await refundWithItsBet(clock, broken, 0);
      const second = await refundWithItsBet(clock, healthy, 10);
      const failure = new Error(`the wallet cannot be read: ${SECRET}`);
      const { worker, metrics, logger } = createWorker(db, {
        clock,
        wallets: failingLock(broken.id, [failure, failure]),
      });

      clock.set(at(T0, 1_010));
      // Examined twice, counted once: the first one reached no outcome.
      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 1 }));

      expect(await storedTransaction(db, first.refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 0,
        nextAttemptAt: at(T0, 1_000).toISOString(),
      });
      expect(await storedTransaction(db, second.refund.id)).toMatchObject({ status: 'PROCESSED' });
      expect(
        linesOf(logger, 'pending reference resolution failed').map((line) => [
          line.fields.transactionId,
          line.fields.step,
          line.fields.errorName,
        ]),
      ).toEqual([
        [first.refund.id, 'SETTLE', 'Error'],
        [first.refund.id, 'RECOVER', 'Error'],
      ]);
      expect(counter(metrics, 'transient_failures_total')).toBe(0);
      expectNothingSensitive(logger, [SECRET, broken.playerId, healthy.playerId]);

      // Once the wallet can be locked again, the next pass settles it.
      expect(await createWorker(db, { clock }).worker.runOnce()).toEqual(
        report({ examined: 1, processed: 1 }),
      );
      await expectReconciled(db, broken.id);
      await expectReconciled(db, healthy.id);
    },
    TIMEOUT_MS,
  );

  it(
    'stops the pass when the recovery meets a transient failure',
    async () => {
      const clock = new FixedClock(T0);
      const broken = await newWallet(db, '100.00');
      const healthy = await newWallet(db, '100.00');
      const first = await refundWithItsBet(clock, broken, 0);
      const second = await refundWithItsBet(clock, healthy, 10);
      const transient = new TransientFailureError('CONNECTION', 'ECONNRESET');
      const { worker, metrics, logger } = createWorker(db, {
        clock,
        wallets: failingLock(broken.id, [new Error(SECRET), transient]),
      });

      clock.set(at(T0, 1_010));
      await expect(worker.runOnce()).rejects.toBe(transient);

      for (const waiting of [first.refund, second.refund]) {
        expect(await storedTransaction(db, waiting.id)).toMatchObject({
          status: 'PENDING_REFERENCE',
          attempts: 0,
        });
      }
      expect(counter(metrics, 'transient_failures_total', { reason: 'CONNECTION' })).toBe(1);
      expect(logger.lines.map((line) => [line.message, line.fields.step])).toEqual([
        ['pending reference resolution failed', 'SETTLE'],
      ]);
      expectNothingSensitive(logger, [SECRET]);

      expect(await createWorker(db, { clock }).worker.runOnce()).toEqual(
        report({ examined: 2, processed: 2 }),
      );
      await expectReconciled(db, broken.id);
      await expectReconciled(db, healthy.id);
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(0);
  });
});
