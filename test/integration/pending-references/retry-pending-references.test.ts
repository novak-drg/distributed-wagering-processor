import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import type { RetryPendingReferencesReport } from '../../../src/wagering/application/retry-pending-references.contract.ts';
import { FailureCode } from '../../../src/wagering/domain/failure-code.ts';
import type { WagerTransaction } from '../../../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../../src/wagering/domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../../src/wagering/domain/wager-transaction-status.ts';
import type { WalletRepository } from '../../../src/wallet/domain/wallet-repository.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { markSensitiveAmount } from '../support/log-hygiene.ts';
import {
  bound,
  brl,
  command,
  createHarness,
  createObserver,
  eventsOf,
  expectEveryWalletIntact,
  FixedClock,
  ledgerOf,
  newWallet,
  storedTransaction,
  type WalletRef,
} from '../wagering-application/support.ts';
import {
  ARRIVAL,
  arrive,
  at,
  counter,
  createWorker,
  EMPTY_REPORT,
  expectNothingSensitive,
  expectReconciled,
  holdWalletLock,
  linesOf,
  report,
  runnerOver,
  waitingChain,
  waitingCount,
} from './support.ts';

// Balances and amounts these tests expect: no log line may hold them.
markSensitiveAmount('75.00', '115.00');

// The worker over the real repositories, with a fixed clock moved by hand to each nextAttemptAt:
// nothing waits for the backoff to pass. Every test leaves no transaction waiting, because a pass
// reads every due transaction of the database.

const T0 = new Date('2026-11-27T12:00:00.000Z');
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

function scenario(options: { batchSize?: number } = {}) {
  const clock = new FixedClock(T0);
  return {
    clock,
    arrivals: createHarness(db, { clock }),
    ...createWorker(db, { clock, ...options }),
  };
}

function bet(wallet: WalletRef, externalTransactionId: string, amount = '25.00') {
  return command(wallet, { externalTransactionId, money: brl(amount) });
}

function reversal(
  wallet: WalletRef,
  kind: WagerTransactionKind,
  referenceExternalTransactionId: string,
  amount = '25.00',
) {
  return command(wallet, { kind, referenceExternalTransactionId, money: brl(amount) });
}

describe('a transaction waiting for its reference', () => {
  it(
    'is processed on its retry once the reference arrived, with events of its own',
    async () => {
      const { clock, arrivals, worker, metrics, logger } = scenario();
      const wallet = await newWallet(db, '100.00');
      const refund = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Refund, 'ext-bet-1'),
      );
      expect(refund.status).toBe(WagerTransactionStatus.PendingReference);
      clock.set(at(T0, 500));
      const placed = await arrive(arrivals, bet(wallet, 'ext-bet-1'));
      expect(placed.status).toBe(WagerTransactionStatus.Processed);

      // The arrival of the reference does not bring the retry forward.
      clock.set(at(T0, 999));
      expect(await worker.runOnce()).toEqual(EMPTY_REPORT);
      expect((await storedTransaction(db, refund.id))?.status).toBe('PENDING_REFERENCE');

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));

      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
        observedBalance: '100.00',
        failureCode: null,
        attempts: 0,
        nextAttemptAt: null,
        processedAt: at(T0, 1_000).toISOString(),
      });
      expect((await ledgerOf(db, wallet.id)).at(-1)).toMatchObject({
        transactionId: refund.id,
        direction: 'CREDIT',
        amount: '25.00',
        balanceBefore: '75.00',
        balanceAfter: '100.00',
      });

      const events = await eventsOf(db, refund.id);
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      const [waiting, processed, changed] = events.map((event) => event.payload);
      // The resolution carries the correlation id of the request that stored it, and no causation.
      const { correlationId } = ARRIVAL;
      for (const event of [waiting, processed, changed]) {
        expect(event?.correlationId).toBe(correlationId);
      }
      for (const event of [processed, changed]) {
        expect(event).not.toHaveProperty('causationId');
        expect(event?.occurredAt).toBe(at(T0, 1_000).toISOString());
      }
      expect(processed?.aggregateId).toBe(refund.id);
      expect(changed?.aggregateId).toBe(wallet.id);

      expect(counter(metrics, 'pending_references_resolved_total', { status: 'PROCESSED' })).toBe(
        1,
      );
      expect(linesOf(logger, 'pending reference handled')).toEqual([
        {
          level: 'info',
          message: 'pending reference handled',
          fields: {
            correlationId,
            transactionId: refund.id,
            walletId: wallet.id,
            providerId: refund.providerId,
            externalTransactionId: refund.externalTransactionId,
            kind: 'REFUND',
            outcome: 'PROCESSED',
            status: 'PROCESSED',
            attempts: 0,
            durationMs: expect.any(Number),
          },
        },
      ]);
      expectNothingSensitive(logger, [wallet.playerId, '25.00', '100.00', '75.00']);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'gets a correlation id of its own for a row that has none, as one stored before the column existed',
    async () => {
      const { clock, arrivals, worker, logger } = scenario();
      const wallet = await newWallet(db, '100.00');
      const refund = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Refund, 'ext-bet-8'),
      );
      const correlationOf = async () =>
        (
          await db.sql<{ correlation_id: string | null }>(
            'SELECT correlation_id FROM wager_transactions WHERE id = ?',
            [refund.id],
          )
        )[0]?.correlation_id;
      expect(await correlationOf()).toBe(ARRIVAL.correlationId);
      await db.sql('UPDATE wager_transactions SET correlation_id = NULL WHERE id = ?', [refund.id]);
      clock.set(at(T0, 500));
      await arrive(arrivals, bet(wallet, 'ext-bet-8'));

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));

      const [, processed, changed] = (await eventsOf(db, refund.id)).map((event) => event.payload);
      const correlationId = processed?.correlationId;
      expect(correlationId).toEqual(expect.any(String));
      expect(correlationId).not.toBe(ARRIVAL.correlationId);
      expect(changed?.correlationId).toBe(correlationId);
      expect(
        linesOf(logger, 'pending reference handled').map((line) => line.fields.correlationId),
      ).toEqual([correlationId]);
      // Never written after the insert, so the resolution leaves the column as it found it.
      expect(await correlationOf()).toBeNull();
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'waits one backoff step at a time without an event, then is rejected at the limit',
    async () => {
      const { clock, arrivals, worker, metrics, logger } = scenario();
      const wallet = await newWallet(db, '100.00');
      const refund = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Refund, 'ext-never-sent'),
      );
      const outboxBefore = (await eventsOf(db, refund.id)).length;

      // First retry 1 s after the wait started, then 2 s, then 4 s (the limit is 2 retries).
      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 1,
        nextAttemptAt: at(T0, 3_000).toISOString(),
      });
      expect((await eventsOf(db, refund.id)).length).toBe(outboxBefore);

      clock.set(at(T0, 2_999));
      expect(await worker.runOnce()).toEqual(EMPTY_REPORT);

      clock.set(at(T0, 3_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 2,
        nextAttemptAt: at(T0, 7_000).toISOString(),
      });
      expect((await eventsOf(db, refund.id)).length).toBe(outboxBefore);

      clock.set(at(T0, 7_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rejected: 1 }));
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: FailureCode.ReferenceNotFound,
        observedBalance: '100.00',
        attempts: 2,
        nextAttemptAt: null,
        processedAt: at(T0, 7_000).toISOString(),
      });
      const events = await eventsOf(db, refund.id);
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionRejected',
      ]);
      expect(events[1]?.payload.data).toMatchObject({
        transactionId: refund.id,
        failureCode: 'REFERENCE_NOT_FOUND',
        rejectedAt: at(T0, 7_000).toISOString(),
      });
      expect(events[1]?.payload.correlationId).toBe(ARRIVAL.correlationId);
      expect(await ledgerOf(db, wallet.id)).toHaveLength(1);

      clock.set(at(T0, 3_600_000));
      expect(await worker.runOnce()).toEqual(EMPTY_REPORT);

      expect(counter(metrics, 'pending_reference_retries_total')).toBe(2);
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'REJECTED' })).toBe(1);
      expect(
        linesOf(logger, 'pending reference handled').map((line) => [
          line.level,
          line.fields.outcome,
          line.fields.attempts,
          line.fields.failureCode,
        ]),
      ).toEqual([
        ['info', 'RESCHEDULED', 1, undefined],
        ['info', 'RESCHEDULED', 2, undefined],
        ['info', 'REJECTED', 2, 'REFERENCE_NOT_FOUND'],
      ]);
      // Three resolutions, each with the correlation id of the request.
      expect(
        linesOf(logger, 'pending reference handled').map((line) => line.fields.correlationId),
      ).toEqual([ARRIVAL.correlationId, ARRIVAL.correlationId, ARRIVAL.correlationId]);
      expectNothingSensitive(logger, [wallet.playerId, '25.00', '100.00']);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'resolves a ROLLBACK delivered before the BET it reverses',
    async () => {
      const { clock, arrivals, worker } = scenario();
      const wallet = await newWallet(db, '100.00');
      const rollback = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Rollback, 'ext-bet-2'),
      );
      expect(rollback.status).toBe(WagerTransactionStatus.PendingReference);
      clock.set(at(T0, 200));
      const placed = await arrive(arrivals, bet(wallet, 'ext-bet-2'));

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));

      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
        observedBalance: '100.00',
      });
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [placed.id, 'DEBIT'],
        [rollback.id, 'CREDIT'],
      ]);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'keeps a ROLLBACK waiting while the REFUND it reverses still waits for the BET',
    async () => {
      const { clock, arrivals, worker } = scenario();
      const wallet = await newWallet(db, '100.00');
      const refundId = 'ext-refund-3';
      const rollback = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Rollback, refundId),
      );
      clock.set(at(T0, 100));
      const refund = await arrive(
        arrivals,
        command(wallet, {
          externalTransactionId: refundId,
          kind: WagerTransactionKind.Refund,
          referenceExternalTransactionId: 'ext-bet-3',
          money: brl('25.00'),
        }),
      );
      clock.set(at(T0, 200));
      const placed = await arrive(arrivals, bet(wallet, 'ext-bet-3'));

      // Both due; the ROLLBACK is the oldest, so it is evaluated while its REFUND still waits.
      clock.set(at(T0, 1_100));
      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 1, rescheduled: 1 }));
      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 1,
        nextAttemptAt: at(T0, 3_100).toISOString(),
      });
      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
      });

      clock.set(at(T0, 3_100));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));
      expect(await storedTransaction(db, rollback.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: refund.id,
        observedBalance: '75.00',
      });
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [placed.id, 'DEBIT'],
        [refund.id, 'CREDIT'],
        [rollback.id, 'DEBIT'],
      ]);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'rejects a REFUND whose BET a WIN settled meanwhile as REFERENCE_ALREADY_SETTLED',
    async () => {
      const betId = 'ext-bet-4';
      const { clock, arrivals, worker, metrics } = scenario();
      const wallet = await newWallet(db, '100.00');
      const waiting = await arrive(arrivals, reversal(wallet, WagerTransactionKind.Refund, betId));
      expect(waiting.status).toBe(WagerTransactionStatus.PendingReference);
      clock.set(at(T0, 200));
      const placed = await arrive(arrivals, bet(wallet, betId));
      const win = await arrive(
        arrivals,
        command(wallet, {
          kind: WagerTransactionKind.Win,
          referenceExternalTransactionId: betId,
          money: brl('40.00'),
        }),
      );
      expect(win.status).toBe(WagerTransactionStatus.Processed);

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, rejected: 1 }));

      expect(await storedTransaction(db, waiting.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: FailureCode.ReferenceAlreadySettled,
        referenceTransactionId: null,
        observedBalance: '115.00',
        attempts: 0,
        nextAttemptAt: null,
        processedAt: at(T0, 1_000).toISOString(),
      });
      const events = await eventsOf(db, waiting.id);
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionRejected',
      ]);
      expect(events[1]?.payload.data).toMatchObject({
        transactionId: waiting.id,
        failureCode: 'REFERENCE_ALREADY_SETTLED',
        rejectedAt: at(T0, 1_000).toISOString(),
      });
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [placed.id, 'DEBIT'],
        [win.id, 'CREDIT'],
      ]);
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'REJECTED' })).toBe(1);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'processes a ROLLBACK whose BET a WIN settled meanwhile: it reverts the BET it names',
    async () => {
      const betId = 'ext-bet-6';
      const { clock, arrivals, worker, metrics } = scenario();
      const wallet = await newWallet(db, '100.00');
      const waiting = await arrive(
        arrivals,
        reversal(wallet, WagerTransactionKind.Rollback, betId),
      );
      expect(waiting.status).toBe(WagerTransactionStatus.PendingReference);
      clock.set(at(T0, 200));
      const placed = await arrive(arrivals, bet(wallet, betId));
      const win = await arrive(
        arrivals,
        command(wallet, {
          kind: WagerTransactionKind.Win,
          referenceExternalTransactionId: betId,
          money: brl('40.00'),
        }),
      );
      expect(win.status).toBe(WagerTransactionStatus.Processed);

      clock.set(at(T0, 1_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));

      expect(await storedTransaction(db, waiting.id)).toMatchObject({
        status: 'PROCESSED',
        failureCode: null,
        referenceTransactionId: placed.id,
        observedBalance: '140.00',
        attempts: 0,
        nextAttemptAt: null,
        processedAt: at(T0, 1_000).toISOString(),
      });
      const events = await eventsOf(db, waiting.id);
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionProcessed',
        'WalletBalanceChanged',
      ]);
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [entry.transactionId, entry.direction]),
      ).toEqual([
        [expect.any(String), 'CREDIT'],
        [placed.id, 'DEBIT'],
        [win.id, 'CREDIT'],
        [waiting.id, 'CREDIT'],
      ]);
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'PROCESSED' })).toBe(
        1,
      );
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it.each([
    [WagerTransactionKind.Refund, 'ext-bet-9'],
    [WagerTransactionKind.Rollback, 'ext-bet-10'],
  ] as const)(
    'reverses the BET once when a REFUND and then a %s of it both waited for it: the second is rejected as REFERENCE_ALREADY_REVERSED',
    async (secondKind, betId) => {
      const { clock, arrivals, worker, metrics } = scenario();
      const wallet = await newWallet(db, '100.00');
      const refund = await arrive(arrivals, reversal(wallet, WagerTransactionKind.Refund, betId));
      clock.set(at(T0, 10));
      const second = await arrive(arrivals, reversal(wallet, secondKind, betId));
      expect([refund.status, second.status]).toEqual([
        WagerTransactionStatus.PendingReference,
        WagerTransactionStatus.PendingReference,
      ]);
      clock.set(at(T0, 200));
      const placed = await arrive(arrivals, bet(wallet, betId));

      // Both due; the REFUND is the older, so it reverses the BET and the second finds it reversed.
      clock.set(at(T0, 1_010));
      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 1, rejected: 1 }));

      expect(await storedTransaction(db, refund.id)).toMatchObject({
        status: 'PROCESSED',
        referenceTransactionId: placed.id,
        observedBalance: '100.00',
      });
      expect(await storedTransaction(db, second.id)).toMatchObject({
        status: 'REJECTED',
        failureCode: FailureCode.ReferenceAlreadyReversed,
        referenceTransactionId: null,
        observedBalance: '100.00',
        attempts: 0,
        nextAttemptAt: null,
        processedAt: at(T0, 1_010).toISOString(),
      });
      // One credit back: the balance is the initial one again.
      expect(
        (await ledgerOf(db, wallet.id)).map((entry) => [
          entry.transactionId,
          entry.direction,
          entry.balanceAfter,
        ]),
      ).toEqual([
        [expect.any(String), 'CREDIT', '100.00'],
        [placed.id, 'DEBIT', '75.00'],
        [refund.id, 'CREDIT', '100.00'],
      ]);
      const events = await eventsOf(db, second.id);
      expect(events.map((event) => event.eventType)).toEqual([
        'WagerTransactionPendingReference',
        'WagerTransactionRejected',
      ]);
      expect(events[1]?.payload.data).toMatchObject({
        transactionId: second.id,
        failureCode: 'REFERENCE_ALREADY_REVERSED',
      });
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'PROCESSED' })).toBe(
        1,
      );
      expect(counter(metrics, 'pending_references_resolved_total', { status: 'REJECTED' })).toBe(1);
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );
});

describe('one pass', () => {
  it(
    'takes at most batchSize transactions, the oldest first',
    async () => {
      const { clock, arrivals, worker } = scenario({ batchSize: 2 });
      const wallet = await newWallet(db, '100.00');
      const refunds: WagerTransaction[] = [];
      for (const index of [1, 2, 3]) {
        clock.set(at(T0, index * 10));
        refunds.push(
          await arrive(
            arrivals,
            reversal(wallet, WagerTransactionKind.Refund, `ext-bet-4-${index}`, '10.00'),
          ),
        );
      }
      clock.set(at(T0, 100));
      for (const index of [1, 2, 3]) {
        await arrive(arrivals, bet(wallet, `ext-bet-4-${index}`, '10.00'));
      }
      const [first, second, third] = refunds;

      clock.set(at(T0, 2_000));
      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 2 }));
      expect((await storedTransaction(db, first?.id ?? ''))?.status).toBe('PROCESSED');
      expect((await storedTransaction(db, second?.id ?? ''))?.status).toBe('PROCESSED');
      expect((await storedTransaction(db, third?.id ?? ''))?.status).toBe('PENDING_REFERENCE');

      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));
      expect((await storedTransaction(db, third?.id ?? ''))?.status).toBe('PROCESSED');
      await expectReconciled(db, wallet.id);
    },
    TIMEOUT_MS,
  );

  it(
    'goes past a transaction whose wallet stays locked: the others are settled, it stays due with no attempt counted',
    async () => {
      const clock = new FixedClock(T0);
      const arrivals = createHarness(db, { clock });
      // A lock wait of 200 ms ends in LOCK_TIMEOUT instead of waiting 5 s.
      const { worker, metrics, logger } = createWorker(db, {
        clock,
        runner: runnerOver(db.orm, 200),
      });
      const locked = await newWallet(db, '100.00');
      const free = [await newWallet(db, '100.00'), await newWallet(db, '100.00')];
      // Due first, so a pass meets the locked wallet before the others.
      const blocked = await arrive(
        arrivals,
        reversal(locked, WagerTransactionKind.Refund, 'ext-bet-5a'),
      );
      const behind: WagerTransaction[] = [];
      for (const [index, wallet] of free.entries()) {
        clock.set(at(T0, 10 * (index + 1)));
        behind.push(
          await arrive(
            arrivals,
            reversal(wallet, WagerTransactionKind.Refund, `ext-bet-5${index}`),
          ),
        );
      }
      clock.set(at(T0, 50));
      await arrive(arrivals, bet(locked, 'ext-bet-5a'));
      for (const [index, wallet] of free.entries()) {
        await arrive(arrivals, bet(wallet, `ext-bet-5${index}`));
      }

      clock.set(at(T0, 1_020));
      const holder = await holdWalletLock(observer, locked.id);
      let pass: RetryPendingReferencesReport;
      try {
        pass = await worker.runOnce();
      } finally {
        await holder.release();
      }

      expect(pass).toEqual(report({ examined: 3, processed: 2 }));
      expect(await storedTransaction(db, blocked.id)).toMatchObject({
        status: 'PENDING_REFERENCE',
        attempts: 0,
        nextAttemptAt: at(T0, 1_000).toISOString(),
      });
      expect(await eventsOf(db, blocked.id)).toHaveLength(1);
      for (const waiting of behind) {
        expect(await storedTransaction(db, waiting.id)).toMatchObject({ status: 'PROCESSED' });
      }
      expect(counter(metrics, 'transient_failures_total', { reason: 'LOCK_TIMEOUT' })).toBe(1);
      const deferred = linesOf(logger, 'pending reference resolution deferred');
      expect(deferred).toEqual([
        {
          level: 'warn',
          message: 'pending reference resolution deferred',
          fields: expect.objectContaining({
            transactionId: blocked.id,
            walletId: locked.id,
            providerId: blocked.providerId,
            step: 'SETTLE',
            errorName: 'TransientFailureError',
            reason: 'LOCK_TIMEOUT',
            code: '55P03',
          }),
        },
      ]);
      expect(
        linesOf(logger, 'pending reference handled').map((line) => line.fields.transactionId),
      ).toEqual(behind.map((waiting) => waiting.id));
      expectNothingSensitive(logger, [locked.playerId, '25.00', '100.00']);

      // Once the wallet is free, the next pass settles it.
      expect(await worker.runOnce()).toEqual(report({ examined: 1, processed: 1 }));
      for (const wallet of [locked, ...free]) {
        await expectReconciled(db, wallet.id);
      }
    },
    TIMEOUT_MS,
  );

  it(
    'after a lock timeout leaves the rest of that wallet to the next pass, so a chain of the wallet resolves in order',
    async () => {
      const { wallet, win, rollback, other, otherWallet } = await waitingChain(db, T0);
      // Another session holds the wallet just past the lock wait of the WIN's run, then lets go:
      // by the time the pass reaches the ROLLBACK the wallet is free.
      const holder = await holdWalletLock(observer, wallet.id);
      let released = false;
      const letGo = async (): Promise<void> => {
        if (!released) {
          released = true;
          await holder.release();
        }
      };
      const { worker, logger } = createWorker(db, {
        clock: new FixedClock(at(T0, 3_010)),
        runner: runnerOver(db.orm, 200),
        maxAttempts: 1,
        wallets: (real): WalletRepository => ({
          ...bound(real),
          lockById: async (id) => {
            try {
              return await real.lockById(id);
            } catch (error) {
              await letGo();
              throw error;
            }
          },
        }),
      });
      let pass: RetryPendingReferencesReport;
      try {
        pass = await worker.runOnce();
      } finally {
        await letGo();
      }

      // The WIN was put off, the ROLLBACK of the same wallet not evaluated, the other wallet settled.
      expect(pass).toEqual(report({ examined: 2, processed: 1 }));
      expect(
        linesOf(logger, 'pending reference resolution deferred').map((l) => l.fields.transactionId),
      ).toEqual([win.id]);
      expect(
        linesOf(logger, 'pending reference handled').map((l) => l.fields.transactionId),
      ).toEqual([other.id]);
      for (const waiting of [win, rollback]) {
        expect(await storedTransaction(db, waiting.id)).toMatchObject({
          status: 'PENDING_REFERENCE',
          attempts: 1,
        });
      }

      expect(await worker.runOnce()).toEqual(report({ examined: 2, processed: 2 }));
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

describe('every wallet this file touched', () => {
  it('keeps balance equal to the sum of its ledger, with no gap in the chain', async () => {
    expect(await expectEveryWalletIntact(db)).toBeGreaterThan(0);
  });
});
