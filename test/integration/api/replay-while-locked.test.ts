import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { LOCK_NOT_AVAILABLE, lockState, settledWithoutWaiting } from '../support/wallet-lock.ts';
import { createObserver } from '../wagering-application/support.ts';
import {
  type ApiContext,
  type ApiResponse,
  bet,
  counter,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  holdWalletLocks,
  money,
  openWalletViaApi,
  rowCounts,
  secretAmounts,
  startApi,
  submit,
} from './support.ts';

// Section 9 through HTTP: a request already decided answers 200 with idempotentReplay, or 409
// with another payload, while another session holds the wallet row locked. PostgreSQL is asked
// whether the request ever waited on that lock; nothing sleeps.

const TIMEOUT_MS = 30_000;

let ctx: ApiContext;
let observer: MikroORM;

beforeAll(async () => {
  ctx = await startApi();
  observer = await createObserver(ctx.db);
});

afterAll(async () => {
  await observer?.close(true);
  await ctx?.close();
});

function lockWaits(): number {
  return ctx.app.metrics.snapshot().histograms.wallet_lock_wait_seconds?.count ?? 0;
}

describe('POST /wagering/transactions with a known key and the wallet lock held', () => {
  it(
    'answers 200 with idempotentReplay true, and 409 for another payload, while the lock stays held',
    async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      const placed = bet(ctx, wallet, '25.00');
      secretAmounts(ctx, '75.00', '30.00');
      const original = await submit(ctx, placed);
      expect([original.status, original.body.status, original.body.idempotentReplay]).toEqual([
        200,
        'PROCESSED',
        false,
      ]);
      const rowsBefore = await rowCounts(ctx);
      const lockWaitsBefore = lockWaits();
      const replaysBefore = counter(ctx, 'wager_transactions_total', {
        status: 'PROCESSED',
        replay: 'true',
      });

      const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
      let replay: ApiResponse;
      let conflict: ApiResponse;
      let state: string;
      try {
        replay = await settledWithoutWaiting(observer, holder.pid, submit(ctx, placed));
        conflict = await settledWithoutWaiting(
          observer,
          holder.pid,
          submit(ctx, { ...placed, body: { ...placed.body, money: money('30.00') } }),
        );
        state = await lockState(observer, wallet.id);
      } finally {
        await holder.release();
      }

      expect(replay.status).toBe(200);
      expect(replay.body).toEqual({ ...original.body, idempotentReplay: true });
      expect(replay.body.balance).toEqual(money('75.00'));
      expect(conflict.status).toBe(409);
      expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      expect(state).toBe(LOCK_NOT_AVAILABLE);
      expect(await rowCounts(ctx)).toEqual(rowsBefore);
      // Neither request asked for the lock.
      expect(lockWaits()).toBe(lockWaitsBefore);
      expect(
        counter(ctx, 'wager_transactions_total', { status: 'PROCESSED', replay: 'true' }),
      ).toBe(replaysBefore + 1);
      expect((await ctx.api.get(`/wallets/${wallet.id}`)).body).toMatchObject({
        balance: money('75.00'),
        version: 2,
      });
    },
    TIMEOUT_MS,
  );
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBe(1);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
