import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createWorker, report } from '../pending-references/support.ts';
import { expectEveryWalletIntact, FixedClock } from '../wagering-application/support.ts';
import {
  type ApiContext,
  bet,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  money,
  openWalletViaApi,
  rowCounts,
  secretAmounts,
  startApi,
  submit,
  type WalletView,
} from './support.ts';

// Replaying a transaction that waited for its reference and was resolved since: the API answers
// with the state it is in now (200 PROCESSED, idempotentReplay true) and the balance observed when
// it was resolved, not the first 202 and not the wallet's current balance. The worker runs once,
// by hand, over the same database; the application's own scheduler is off in these tests.

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi();
});

afterAll(async () => {
  await ctx?.close();
});

/** Runs the reference worker once, with a clock past the first retry, and returns its report. */
async function resolvePending() {
  const clock = new FixedClock(new Date(Date.now() + 60_000));
  const { worker } = createWorker(ctx.db, { clock });
  return worker.runOnce();
}

/**
 * A reversal that arrived before its BET (202), then the BET (balance 90.00), then the worker
 * resolving it (balance 100.00), then a BET of 30.00 that moves the balance on to 70.00.
 */
async function resolvedReversal(kind: 'REFUND' | 'ROLLBACK') {
  const wallet: WalletView = await openWalletViaApi(ctx, '100.00');
  const placed = bet(ctx, wallet, '10.00');
  const waiting = bet(ctx, wallet, '10.00', {
    kind,
    referenceExternalTransactionId: placed.body.externalTransactionId,
  });
  secretAmounts(ctx, '90.00', '70.00');

  const first = await submit(ctx, waiting);
  expect(first.status).toBe(202);
  expect(first.body).toEqual({
    transactionId: expect.any(String),
    status: 'PENDING_REFERENCE',
    idempotentReplay: false,
  });
  expect((await submit(ctx, placed)).body.balance).toEqual(money('90.00'));
  expect(await resolvePending()).toEqual(report({ examined: 1, processed: 1 }));
  expect((await submit(ctx, bet(ctx, wallet, '30.00'))).body.balance).toEqual(money('70.00'));
  return { wallet, waiting, first };
}

describe.each(['REFUND', 'ROLLBACK'] as const)('a %s that waited and was resolved', (kind) => {
  it('is replayed as 200 PROCESSED with the balance observed when it was resolved', async () => {
    const { wallet, waiting, first } = await resolvedReversal(kind);
    const before = await rowCounts(ctx);
    const debits = await debitCount(ctx, wallet.id);

    const again = await submit(ctx, waiting);

    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      transactionId: first.body.transactionId,
      status: 'PROCESSED',
      balance: money('100.00'),
      idempotentReplay: true,
    });
    expect(await rowCounts(ctx)).toEqual(before);
    expect(await debitCount(ctx, wallet.id)).toBe(debits);
    expect((await ctx.api.get(`/wallets/${wallet.id}`)).body.balance).toEqual(money('70.00'));
    const view = await ctx.api.get(`/wagering/transactions/${first.body.transactionId}`);
    expect(view.body).toMatchObject({ status: 'PROCESSED', balance: money('100.00') });
    await expectEveryWalletIntact(ctx.db);
  });

  it('answers the same key with another body with 409 IDEMPOTENCY_KEY_CONFLICT, changing nothing', async () => {
    const { wallet, waiting } = await resolvedReversal(kind);
    const before = await rowCounts(ctx);

    const response = await submit(ctx, {
      key: waiting.key,
      body: { ...waiting.body, money: money('11.00') },
    });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      message: 'this Idempotency-Key was already used with a different payload',
      correlationId: expect.any(String),
    });
    expect(await rowCounts(ctx)).toEqual(before);
    expect((await ctx.api.get(`/wallets/${wallet.id}`)).body.balance).toEqual(money('70.00'));
    await expectEveryWalletIntact(ctx.db);
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBe(4);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
