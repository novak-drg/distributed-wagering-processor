import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { pollUntil } from '../support/poll.ts';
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

const LOCK_NOT_AVAILABLE = '55P03';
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

/** Whether PostgreSQL shows a session of this database blocked by `holder`. */
async function blockedBy(holder: number): Promise<boolean> {
  const rows = await observer.em.fork().execute<{ pid: number }[]>(
    `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND ?::integer = ANY(pg_blocking_pids(pid))`,
    [holder],
  );
  return rows.length > 0;
}

/** Awaits `running`, failing as soon as a session is seen blocked by `holder` before it settles. */
async function settledWithoutWaiting<T>(holder: number, running: Promise<T>): Promise<T> {
  let settled = false;
  running.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  const seen = await pollUntil(
    `the request answered, or a session blocked by backend ${holder}`,
    async () => {
      if (settled) {
        return 'answered';
      }
      return (await blockedBy(holder)) ? 'waited for the wallet lock' : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 5 },
  );
  expect(seen).toBe('answered');
  return running;
}

/** The lock state of the wallet row as another session finds it, without waiting. */
async function lockState(walletId: string): Promise<string> {
  try {
    await observer.em
      .fork()
      .execute('SELECT id FROM wallets WHERE id = ? FOR UPDATE NOWAIT', [walletId]);
    return 'acquired';
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === 'string' ? code : 'unknown';
  }
}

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
        replay = await settledWithoutWaiting(holder.pid, submit(ctx, placed));
        conflict = await settledWithoutWaiting(
          holder.pid,
          submit(ctx, { ...placed, body: { ...placed.body, money: money('30.00') } }),
        );
        state = await lockState(wallet.id);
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
