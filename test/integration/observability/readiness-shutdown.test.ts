import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import {
  type ApiContext,
  expectNoSensitiveLogs,
  holdWalletLocks,
  type LockHolder,
  openWalletViaApi,
  waitForLockWaiters,
} from '../api/support.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { expectEveryWalletIntact } from '../wagering-application/support.ts';
import {
  ALL_WORKERS,
  createWorld,
  linesWith,
  sendWager,
  startWorkersApp,
  type World,
} from '../workers/support.ts';

// While the application shuts down, readiness fails from the start of close() until the HTTP
// server closes, so a load balancer stops sending requests; the other routes keep answering while
// the workers drain. Here the drain is held open by a message stuck on a locked wallet.

setDefaultTimeout(60_000);

const SHUTDOWN_LINES = new Set([
  'workers stopping',
  'worker stopped',
  'workers stopped',
  'shutdown hook executed',
]);

describe('readiness during shutdown', () => {
  let world: World;
  let ctx: ApiContext | undefined;

  beforeAll(async () => {
    world = await createWorld();
  });

  afterAll(async () => {
    try {
      markSensitiveText(...world.secretTexts);
      markSensitiveAmount(...world.secretAmounts);
      await ctx?.close();
    } finally {
      await world?.close();
    }
  });

  it('answers 503 shutting_down while the workers drain, and a business route still 200', async () => {
    const app = await startWorkersApp(world, ALL_WORKERS);
    ctx = app;
    const wallet = await openWalletViaApi(app, '100.00');
    let holder: LockHolder | undefined = await holdWalletLocks(world.db.orm, [wallet.id]);
    let closing: Promise<void> | undefined;
    let closeError: unknown;
    try {
      await sendWager(world, wallet);
      // The consumer holds the message, stuck on the wallet lock: the drain cannot end before
      // the lock is released.
      await waitForLockWaiters(world.db.orm, holder.pid, { waiting: 1, blockedByHolder: 1 });

      closing = app.close().catch((error: unknown) => {
        closeError = error;
      });

      const first = await pollUntil(
        'readiness answering 503 shutting_down',
        async () => {
          const response = await app.api.get('/health/ready');
          return response.status === 503 && response.body.status === 'shutting_down'
            ? response
            : undefined;
        },
        { timeoutMs: 5_000, intervalMs: 10 },
      );
      expect(first.body).toEqual({
        status: 'shutting_down',
        checks: { postgres: 'up', sqs: 'up' },
      });
      expect(first.headers.get('retry-after')).toBeNull();

      // Still draining: the workers started to stop and cannot finish while the lock is held.
      await pollUntil(
        'the workers stopping',
        async () => linesWith(app, 'workers stopping').at(0),
        { timeoutMs: 5_000, intervalMs: 10 },
      );
      const during = await app.api.get('/health/ready');
      expect(during.status).toBe(503);
      expect(during.body).toEqual({
        status: 'shutting_down',
        checks: { postgres: 'up', sqs: 'up' },
      });
      const read = await app.api.get(`/wallets/${wallet.id}`);
      expect(read.status).toBe(200);
      expect(read.body.id).toBe(wallet.id);
      expect(linesWith(app, 'workers stopped')).toEqual([]);

      await holder.release();
      holder = undefined;
      await closing;
      expect(closeError).toBeUndefined();
    } finally {
      await holder?.release();
      await closing;
    }
    ctx = undefined;

    // The held message finished within the drain, and the workers stopped before the resources.
    expect(linesWith(app, 'worker stopped', { worker: 'queue-consumer' })).toEqual([
      expect.objectContaining({ finishedInTime: true, unfinished: 0 }),
    ]);
    expect(
      app.logs.records
        .map((record) => String(record.msg))
        .filter((message) => SHUTDOWN_LINES.has(message)),
    ).toEqual([
      'workers stopping',
      'worker stopped',
      'worker stopped',
      'worker stopped',
      'workers stopped',
      'shutdown hook executed',
    ]);
    // Every readiness answer in the window is a 503 of the health path, logged at debug.
    const readiness = app.logs
      .withMessage('request completed')
      .filter((record) => record.path === '/health/ready');
    expect(readiness.length).toBeGreaterThanOrEqual(2);
    for (const record of readiness) {
      expect(record).toMatchObject({ level: 'debug', statusCode: 503 });
    }
    expect(app.logs.records.filter((record) => record.level === 'error')).toEqual([]);
    expect(await expectEveryWalletIntact(world.db)).toBe(1);
    expect(expectNoSensitiveLogs(app)).toBeGreaterThan(0);
  });
});
