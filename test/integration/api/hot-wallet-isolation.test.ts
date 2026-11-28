import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { MikroORM } from '@mikro-orm/postgresql';
import { POOL_ACQUIRE_TIMEOUT_MS } from '../../../src/database/mikro-orm.config.ts';
import { LogCapture, startApp } from '../support/app-factory.ts';
import { createTestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { createObserver } from '../wagering-application/support.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  counter,
  debitCount,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  holdWalletLocks,
  money,
  openWalletViaApi,
  type Submission,
  secretAmounts,
  storedTransactions,
  submit,
  type WalletView,
  waitForLockWaiters,
} from './support.ts';

// Section 8, "wallets are processed in parallel", with one wallet far more contended than the rest.
// The application runs on a pool of 10 connections, so 2 runs of one wallet may hold a connection
// at once; the other requests on that wallet wait in line in the process, without a connection,
// and the other wallets keep the rest of the pool. The test holds the hot wallet's row from a
// session of its own and reads PostgreSQL's view of who waits for it; nothing sleeps.

const POOL = 10;
/** A fifth of the pool. */
const SLOTS = 2;
const HOT_REQUESTS = 40;
const COLD_WALLETS = 4;
const COLD_BETS_PER_WALLET = 3;
/**
 * The runs holding a slot wait this long for the row lock, longer than the line's own deadline
 * (the production lock_timeout, 5 s): a request that times out within the test timed out in line.
 */
const LOCK_TIMEOUT_MS = 20_000;
const TIMEOUT_MS = 60_000;
const CONTENTIONS = 'wallet_lock_contentions_total';

let ctx: ApiContext;
let observer: MikroORM;

beforeAll(async () => {
  const db = await createTestDatabase();
  const logs = new LogCapture();
  const app = await startApp(
    integrationConfig({ DATABASE_NAME: db.name, DATABASE_POOL_MAX: String(POOL) }),
    {
      logs,
      transactionRunnerOptions: {
        lockTimeoutMs: LOCK_TIMEOUT_MS,
        statementTimeoutMs: 30_000,
        idleInTransactionTimeoutMs: 60_000,
      },
    },
  );
  ctx = {
    db,
    app,
    api: new ApiClient(app.baseUrl),
    logs,
    secretTexts: new Set(),
    secretAmounts: new Set(),
    close: async () => {
      try {
        await app.close();
      } finally {
        await db.drop();
      }
    },
  };
  observer = await createObserver(ctx.db);
});

afterAll(async () => {
  await observer?.close(true);
  await ctx?.close();
});

/** Sessions of this database waiting for a lock right now: only the application's ever do. */
async function lockWaitersNow(): Promise<number> {
  const [row] = await observer.em.fork().execute<{ waiting: number }[]>(
    `SELECT count(*)::integer AS waiting FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return row?.waiting ?? -1;
}

/** Reads lockWaitersNow() back to back until stopped, and keeps the most it saw. */
function sampleLockWaiters(): { stop(): Promise<number> } {
  let stopped = false;
  let most = 0;
  const sampling = (async () => {
    while (!stopped) {
      most = Math.max(most, await lockWaitersNow());
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await sampling;
      return most;
    },
  };
}

/** Submits every request at once and tracks how many have answered. */
function submitAll(submissions: readonly Submission[]): {
  responses: Promise<ApiResponse[]>;
  answered(): number;
} {
  let answered = 0;
  const responses = Promise.all(
    submissions.map(async (submission) => {
      const response = await submit(ctx, submission);
      answered += 1;
      return response;
    }),
  );
  return { responses, answered: () => answered };
}

function waitsForTheWallet(): { count: number; sum: number } {
  return ctx.app.metrics.snapshot().histograms.wallet_lock_wait_seconds ?? { count: 0, sum: 0 };
}

describe('one wallet whose requests outnumber its slots', () => {
  it(
    'leaves the pool to the other wallets while 40 requests wait for it, and applies all 40 once its lock is let go',
    async () => {
      const hot = await openWalletViaApi(ctx, '1000.00');
      const colds: WalletView[] = [];
      for (let index = 0; index < COLD_WALLETS; index += 1) {
        colds.push(await openWalletViaApi(ctx, '100.00'));
      }
      secretAmounts(ctx, '2.00', '999.00', '959.00', '99.00', '98.00', '97.00');
      // Decided before the lock is taken; sent again while the line is full.
      const decided = bet(ctx, hot, '1.00');
      expect((await submit(ctx, decided)).status).toBe(200);
      const contentionsBefore = counter(ctx, CONTENTIONS);

      const holder = await holdWalletLocks(ctx.db.orm, [hot.id]);
      const sampler = sampleLockWaiters();
      const hotRequests = submitAll(
        Array.from({ length: HOT_REQUESTS }, () => bet(ctx, hot, '1.00')),
      );
      let coldResponses: ApiResponse[];
      let slowestColdMs = 0;
      let replay: ApiResponse;
      let conflict: ApiResponse;
      let joinedLineWithReplay: number;
      let hotAnsweredWhileHeld: number;
      let mostLockWaiters: number;
      try {
        // SLOTS runs wait for the row lock in PostgreSQL; every other request waits in line.
        await waitForLockWaiters(observer, holder.pid, { waiting: SLOTS, blockedByHolder: 1 });
        await pollUntil(
          `${HOT_REQUESTS - SLOTS} requests waiting in line`,
          async () =>
            counter(ctx, CONTENTIONS) - contentionsBefore === HOT_REQUESTS - SLOTS
              ? true
              : undefined,
          { timeoutMs: 20_000, intervalMs: 5 },
        );

        // One client per cold wallet, all at once: none of them waits for another's lock, so every
        // lock waiter the sampler sees waits for the hot wallet.
        const perWallet = await Promise.all(
          colds.map(async (cold) => {
            const answered: ApiResponse[] = [];
            for (let index = 0; index < COLD_BETS_PER_WALLET; index += 1) {
              const startedAt = performance.now();
              answered.push(await submit(ctx, bet(ctx, cold, '1.00')));
              slowestColdMs = Math.max(slowestColdMs, performance.now() - startedAt);
            }
            return answered;
          }),
        );
        coldResponses = perWallet.flat();
        const contentionsBeforeReplay = counter(ctx, CONTENTIONS);
        replay = await submit(ctx, decided);
        conflict = await submit(ctx, {
          ...decided,
          body: { ...decided.body, money: money('2.00') },
        });
        joinedLineWithReplay = counter(ctx, CONTENTIONS) - contentionsBeforeReplay;
        hotAnsweredWhileHeld = hotRequests.answered();
      } finally {
        mostLockWaiters = await sampler.stop();
        await holder.release();
      }
      const hotResponses = await hotRequests.responses;

      // The cold wallets were served while the hot one still waited, with no wait for a connection.
      expect(coldResponses.map((response) => [response.status, response.body.status])).toEqual(
        Array.from({ length: COLD_WALLETS * COLD_BETS_PER_WALLET }, () => [200, 'PROCESSED']),
      );
      expect(slowestColdMs).toBeLessThan(POOL_ACQUIRE_TIMEOUT_MS);
      expect(hotAnsweredWhileHeld).toBe(0);
      // No more than SLOTS sessions of the application ever waited for the hot wallet's lock.
      expect(mostLockWaiters).toBe(SLOTS);
      // A request already decided answered without joining the line.
      expect([replay.status, replay.body.idempotentReplay]).toEqual([200, true]);
      expect(replay.body.transactionId).toBeDefined();
      expect(conflict.status).toBe(409);
      expect(joinedLineWithReplay).toBe(0);

      // Let go, every hot request applied once, in some order, on the exact balance.
      expect(
        hotResponses.map((response) => [
          response.status,
          response.body.status,
          response.body.idempotentReplay,
        ]),
      ).toEqual(Array.from({ length: HOT_REQUESTS }, () => [200, 'PROCESSED', false]));
      expect(new Set(hotResponses.map((response) => response.body.transactionId)).size).toBe(
        HOT_REQUESTS,
      );
      const balance = await ctx.api.get(`/wallets/${hot.id}`);
      expect(balance.body.balance).toEqual(money('959.00'));
      expect(await debitCount(ctx, hot.id)).toBe(HOT_REQUESTS + 1);
      const stored = await storedTransactions(ctx, hot.id);
      expect(stored).toHaveLength(HOT_REQUESTS + 1);
      expect(new Set(stored.map((row) => row.status))).toEqual(new Set(['PROCESSED']));
      for (const cold of colds) {
        expect((await ctx.api.get(`/wallets/${cold.id}`)).body.balance).toEqual(money('97.00'));
      }
      expect(counter(ctx, 'transient_failures_total', { reason: 'POOL_EXHAUSTED' })).toBe(0);
      expect(await expectEveryWalletConsistent(ctx)).toBe(1 + COLD_WALLETS);
      expectNoSensitiveLogs(ctx);
    },
    TIMEOUT_MS,
  );

  it(
    'answers 503 with Retry-After to the requests still in line when the lock outlives the wait, and applies each once when resent',
    async () => {
      const wallet = await openWalletViaApi(ctx, '100.00');
      secretAmounts(ctx, '94.00');
      const submissions = Array.from({ length: SLOTS + 4 }, () => bet(ctx, wallet, '1.00'));
      const contentionsBefore = counter(ctx, CONTENTIONS);
      const lockTimeoutsBefore = counter(ctx, 'transient_failures_total', {
        reason: 'LOCK_TIMEOUT',
      });
      const waitsBefore = waitsForTheWallet();

      const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
      const requests = submitAll(submissions);
      let joinedLine: number;
      try {
        await waitForLockWaiters(observer, holder.pid, { waiting: SLOTS, blockedByHolder: 1 });
        // The requests in line give up after the production lock_timeout; the SLOTS runs at the
        // row lock still wait, for LOCK_TIMEOUT_MS.
        await pollUntil(
          'the requests in line answered',
          async () => (requests.answered() === submissions.length - SLOTS ? true : undefined),
          { timeoutMs: 15_000, intervalMs: 20 },
        );
        // Read while the runs at the row lock still wait, so only the line has counted.
        joinedLine = counter(ctx, CONTENTIONS) - contentionsBefore;
      } finally {
        await holder.release();
      }
      const responses = await requests.responses;

      const failed = responses.flatMap((response, index) =>
        response.status === 503 ? [submissions[index] as Submission] : [],
      );
      expect(failed).toHaveLength(submissions.length - SLOTS);
      for (const response of responses.filter((each) => each.status === 503)) {
        expect(response.headers.get('retry-after')).toBe('1');
        expect(response.body.code).toBe('TEMPORARILY_UNAVAILABLE');
      }
      expect(responses.filter((response) => response.status === 200)).toHaveLength(SLOTS);
      expect(joinedLine).toBe(failed.length);
      expect(
        counter(ctx, 'transient_failures_total', { reason: 'LOCK_TIMEOUT' }) - lockTimeoutsBefore,
      ).toBe(failed.length);
      // Each wait in line was observed with the other waits for the wallet, at its deadline.
      expect(waitsForTheWallet().sum - waitsBefore.sum).toBeGreaterThan(failed.length * 4.5);
      const lines = ctx.logs
        .withMessage('request failed with a server error')
        .filter((record) => record.reason === 'LOCK_TIMEOUT');
      expect(lines).toHaveLength(failed.length);
      for (const line of lines) {
        expect(line).toMatchObject({ errorName: 'TransientFailureError', code: '55P03' });
      }

      const resent = await Promise.all(failed.map((submission) => submit(ctx, submission)));
      const again = await Promise.all(failed.map((submission) => submit(ctx, submission)));

      expect(resent.map((response) => [response.status, response.body.idempotentReplay])).toEqual(
        failed.map(() => [200, false]),
      );
      expect(again.map((response) => [response.status, response.body.idempotentReplay])).toEqual(
        failed.map(() => [200, true]),
      );
      expect((await ctx.api.get(`/wallets/${wallet.id}`)).body.balance).toEqual(money('94.00'));
      expect(await debitCount(ctx, wallet.id)).toBe(submissions.length);
      expect(await storedTransactions(ctx, wallet.id)).toHaveLength(submissions.length);
      expectNoSensitiveLogs(ctx);
    },
    TIMEOUT_MS,
  );
});
