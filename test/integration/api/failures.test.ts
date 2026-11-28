import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { findClosedPort, LogCapture, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { integrationConfig } from '../support/env.ts';
import { newId, openWallet } from '../support/fixtures.ts';
import { markSensitiveAmount, markSensitiveText } from '../support/log-hygiene.ts';
import {
  ApiClient,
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
  startApi,
  storedTransactions,
  submit,
} from './support.ts';

// Failures over HTTP. A transient one (a lock held past lock_timeout, a database that cannot be
// reached) answers 503 with Retry-After and leaves nothing behind, so resending the same request
// with the same key is safe; an unexpected one answers 500 INTERNAL_ERROR. Neither tells the
// client the cause, and neither logs the driver's message.

const LOCK_TIMEOUT_MS = 300;

let ctx: ApiContext;

beforeAll(async () => {
  ctx = await startApi({
    transactionRunnerOptions: {
      lockTimeoutMs: LOCK_TIMEOUT_MS,
      statementTimeoutMs: 5_000,
      idleInTransactionTimeoutMs: 10_000,
    },
  });
});

afterAll(async () => {
  await ctx?.close();
});

function expectTemporarilyUnavailable(response: ApiResponse, correlationId?: string): void {
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('1');
  expect(response.body).toEqual({
    code: 'TEMPORARILY_UNAVAILABLE',
    message:
      'the service is temporarily unavailable; retry the same request with the same Idempotency-Key',
    correlationId: correlationId ?? expect.any(String),
  });
}

describe('a wallet lock held past lock_timeout', () => {
  it('answers the submission with 503 and nothing stored; the same request then applies', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const submission = bet(ctx, wallet, '25.00');
    // The balance the bet leaves.
    markSensitiveAmount('75.00');
    const before = await rowCounts(ctx);
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    let blocked: ApiResponse;
    let read: ApiResponse;
    try {
      blocked = await submit(ctx, submission, { 'x-correlation-id': 'lock-timeout-1' });
      // A plain read takes no lock, so it is not held up.
      read = await ctx.api.get(`/wallets/${wallet.id}`);
    } finally {
      await holder.release();
    }

    expectTemporarilyUnavailable(blocked, 'lock-timeout-1');
    expect(read.status).toBe(200);
    expect(await rowCounts(ctx)).toEqual(before);
    expect(counter(ctx, 'transient_failures_total', { reason: 'LOCK_TIMEOUT' })).toBe(1);
    const [line] = ctx.logs
      .withMessage('request failed with a server error')
      .filter((record) => record.correlationId === 'lock-timeout-1');
    expect(line).toMatchObject({
      level: 'warn',
      errorName: 'TransientFailureError',
      code: '55P03',
      reason: 'LOCK_TIMEOUT',
    });
    expect(JSON.stringify(line)).not.toContain('lock timeout');

    const retried = await submit(ctx, submission);

    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({
      status: 'PROCESSED',
      balance: money('75.00'),
      idempotentReplay: false,
    });
    expect(await storedTransactions(ctx, wallet.id)).toHaveLength(1);
  });

  it('answers a reconciliation, which takes no wallet lock, with 200', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    let response: ApiResponse;
    try {
      response = await ctx.api.post(`/wallets/${wallet.id}/reconciliation`);
    } finally {
      await holder.release();
    }

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ consistent: true, checkedEntries: 1 });
  });
});

describe('a database that cannot be reached', () => {
  let unreachable: RunningApp;
  let api: ApiClient;
  const logs = new LogCapture();

  beforeAll(async () => {
    const closedPort = await findClosedPort();
    unreachable = await startApp(integrationConfig({ DATABASE_PORT: String(closedPort) }), {
      logs,
    });
    api = new ApiClient(unreachable.baseUrl);
  });

  afterAll(async () => {
    await unreachable?.close();
  });

  it('answers every endpoint that reads or writes with 503', async () => {
    const walletId = newId();
    const transactionPlayer = `player-${newId()}`;
    const walletPlayer = `player-${newId()}`;
    const key = `key-${newId()}`;
    markSensitiveText(transactionPlayer, walletPlayer, key);
    markSensitiveAmount('1.00');
    const transaction = {
      providerId: 'provider-a',
      externalTransactionId: `ext-${newId()}`,
      playerId: transactionPlayer,
      walletId,
      roundId: 'round-1',
      gameId: 'game-1',
      kind: 'BET',
      money: money('1.00'),
    };
    const requests: [string, () => Promise<ApiResponse>][] = [
      [
        'POST /wallets',
        () =>
          api.post('/wallets', {
            playerId: walletPlayer,
            initialBalance: money('1.00'),
          }),
      ],
      [
        'POST /wagering/transactions',
        () =>
          api.post('/wagering/transactions', transaction, {
            'Idempotency-Key': key,
          }),
      ],
      ['GET /wallets/:id', () => api.get(`/wallets/${walletId}`)],
      ['GET /wallets/:id/ledger', () => api.get(`/wallets/${walletId}/ledger`)],
      ['POST reconciliation', () => api.post(`/wallets/${walletId}/reconciliation`)],
      ['GET /wagering/transactions/:id', () => api.get(`/wagering/transactions/${newId()}`)],
      [
        'GET /providers/...',
        () => api.get(`/providers/provider-a/wagering/transactions/ext-${newId()}`),
      ],
    ];

    for (const [, send] of requests) {
      expectTemporarilyUnavailable(await send());
    }
    expect(
      unreachable.metrics.snapshot().counters['transient_failures_total{reason="CONNECTION"}'],
    ).toBe(requests.length);
    const errors = logs.withMessage('request failed with a server error');
    expect(errors).toHaveLength(requests.length);
    for (const line of errors) {
      expect(line).toMatchObject({ reason: 'CONNECTION', code: 'ECONNREFUSED' });
    }
  });

  it('stays alive and reports not ready', async () => {
    expect((await api.get('/health/live')).status).toBe(200);
    expect((await api.get('/health/ready')).status).toBe(503);
  });

  it('logs the 503 of the readiness check at debug, like every /health request', async () => {
    const response = await api.get('/health/ready', { 'x-correlation-id': 'ready-503' });

    expect(response.status).toBe(503);
    const lines = logs.records.filter((record) => record.correlationId === 'ready-503');
    expect(lines.filter((record) => record.msg === 'request completed')).toEqual([
      expect.objectContaining({ level: 'debug', path: '/health/ready', statusCode: 503 }),
    ]);
    expect(lines.filter((record) => record.level === 'error')).toEqual([]);
  });
});

describe('an unexpected database error', () => {
  let broken: TestDatabase;
  let app: RunningApp;
  let api: ApiClient;
  const logs = new LogCapture();

  beforeAll(async () => {
    // The test renames the ledger table away, so there is no ledger to check on drop.
    broken = await createTestDatabase({ walletsDivergeOnPurpose: true });
    app = await startApp(broken.config, { logs });
    api = new ApiClient(app.baseUrl);
  });

  afterAll(async () => {
    await app?.close();
    await broken?.drop();
  });

  it('answers 500 INTERNAL_ERROR and logs the SQLSTATE, never the driver message', async () => {
    const { wallet } = await openWallet(broken, { balance: '10.00' });
    // A schema the code does not expect: the ledger query fails with 42P01 (undefined table).
    await broken.sql('ALTER TABLE wallet_ledger_entries RENAME TO wallet_ledger_entries_moved');

    const response = await api.get(`/wallets/${wallet.id}/ledger`, {
      'x-correlation-id': 'unexpected-1',
    });

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'an unexpected error occurred',
      correlationId: 'unexpected-1',
    });
    const [line] = logs.withMessage('request failed with a server error');
    expect(line).toMatchObject({
      level: 'error',
      correlationId: 'unexpected-1',
      errorName: 'PersistenceError',
      code: '42P01',
    });
    expect(JSON.stringify(logs.records)).not.toContain('does not exist');
    expect(response.text).not.toContain('wallet_ledger_entries');
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
  });

  it('never logged a player id, amount, balance or key', () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
  });
});
