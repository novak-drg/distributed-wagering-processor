import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { POOL_MAX_CONNECTIONS } from '../../../src/database/mikro-orm.config.ts';
import { HEALTH_APPLICATION_NAME } from '../../../src/observability/health/checkers.ts';
import { DEFAULT_HEALTH_CHECK_TIMEOUT_MS } from '../../../src/observability/health/health.service.ts';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  expectEveryWalletConsistent,
  holdWalletLocks,
  openWalletViaApi,
  submit,
  waitForLockWaiters,
} from '../api/support.ts';
import { LogCapture, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';

// Section 12, "readiness: PostgreSQL reachable": the check runs on a connection of its own, so an
// instance whose request pool is held by requests waiting for one wallet's lock still reports the
// database up, within the check timeout. (A database that is really unreachable reports down:
// test/integration/readiness.test.ts.)

/** Sessions of the readiness check's own pool in `database`. */
async function healthSessions(database: TestDatabase): Promise<number> {
  const [row] = await database.sql<{ sessions: number }>(
    `SELECT count(*)::integer AS sessions FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = ?`,
    [HEALTH_APPLICATION_NAME],
  );
  return row?.sessions ?? -1;
}

describe('readiness with every connection of the request pool waiting for a wallet lock', () => {
  const logs = new LogCapture();
  let own: TestDatabase;
  let app: RunningApp | undefined;
  let ctx: ApiContext;

  beforeAll(async () => {
    // A database of its own, so the application's are the only health sessions in it.
    own = await createTestDatabase();
    // One wallet may take every connection: the pool is meant to run out.
    app = await startApp(integrationConfig({ DATABASE_NAME: own.name }), {
      logs,
      walletSlots: POOL_MAX_CONNECTIONS,
    });
    ctx = {
      db: own,
      app,
      api: new ApiClient(app.baseUrl),
      logs,
      secretTexts: new Set(),
      secretAmounts: new Set(),
      close: () => app?.close() ?? Promise.resolve(),
    };
  });

  afterAll(async () => {
    try {
      await app?.close();
    } finally {
      await own?.drop();
    }
  });

  it('answers 200 with postgres up within the check timeout, on one session of its own', async () => {
    const wallet = await openWalletViaApi(ctx, '211.53');
    const holder = await holdWalletLocks(own.orm, [wallet.id]);
    const submissions: Promise<ApiResponse>[] = [];
    let status: number;
    let body: unknown;
    let elapsedMs: number;
    let sessions: number;
    try {
      for (let index = 0; index < POOL_MAX_CONNECTIONS + 10; index += 1) {
        submissions.push(submit(ctx, bet(ctx, wallet, '1.53')));
      }
      // PostgreSQL's own view: every pooled connection of the requests waits for the test's lock.
      await waitForLockWaiters(own.orm, holder.pid, {
        waiting: POOL_MAX_CONNECTIONS,
        blockedByHolder: 1,
      });
      const startedAt = performance.now();
      const response = await fetch(`${ctx.app.baseUrl}/health/ready`);
      body = await response.json();
      elapsedMs = performance.now() - startedAt;
      status = response.status;
      sessions = await healthSessions(own);
    } finally {
      await holder.release();
    }
    const responses = await Promise.all(submissions);

    expect({ status, body }).toEqual({
      status: 200,
      body: { status: 'ok', checks: { postgres: 'up', sqs: 'up' } },
    });
    expect(elapsedMs).toBeLessThan(DEFAULT_HEALTH_CHECK_TIMEOUT_MS);
    // One session of the check, apart from the 20 of the requests.
    expect(sessions).toBe(1);
    expect(logs.withMessage('readiness check failed')).toEqual([]);
    // Released, the lock lets every request through.
    expect(responses.map((response) => response.status)).toEqual(
      Array.from({ length: POOL_MAX_CONNECTIONS + 10 }, () => 200),
    );
    await expectEveryWalletConsistent(ctx);
  });

  it('closes its session when the application closes', async () => {
    expect((await fetch(`${ctx.app.baseUrl}/health/ready`)).status).toBe(200);
    expect(await healthSessions(own)).toBe(1);

    await app?.close();
    app = undefined;

    await pollUntil(
      'the health session closed',
      async () => ((await healthSessions(own)) === 0 ? true : undefined),
      { timeoutMs: 5_000, intervalMs: 50 },
    );
  });
});
