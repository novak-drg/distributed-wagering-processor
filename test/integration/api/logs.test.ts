import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { LogCapture, type LogRecord } from '../support/app-factory.ts';
import { newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import {
  type ApiContext,
  bet,
  CORRELATION_ID,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  IDEMPOTENCY_KEY,
  money,
  newPlayerId,
  openWalletViaApi,
  PROVIDER,
  secretAmounts,
  startApi,
  submit,
  type WalletView,
} from './support.ts';

// Section 12 over HTTP: structured log lines carry the request's correlation id and the ids of
// what was handled, and no line carries a player id, an amount, a balance or a key. The id the
// client sends comes back in the response header and reaches the integration events too.

let ctx: ApiContext;
let wallet: WalletView;

beforeAll(async () => {
  ctx = await startApi();
  // Amounts no other line could contain by chance.
  wallet = await openWalletViaApi(ctx, '8137.29');
});

afterAll(async () => {
  await ctx?.close();
});

function linesOf(correlationId: string): LogRecord[] {
  return ctx.logs.records.filter((record) => record.correlationId === correlationId);
}

async function eventCorrelationIds(transactionId: string): Promise<unknown[]> {
  const rows = await ctx.db.sql<{ payload: { correlationId: string } | string }>(
    `SELECT payload FROM outbox_messages WHERE payload -> 'data' ->> 'transactionId' = ?
      ORDER BY occurred_at, id`,
    [transactionId],
  );
  return rows.map((row) =>
    typeof row.payload === 'string'
      ? JSON.parse(row.payload).correlationId
      : row.payload.correlationId,
  );
}

describe('wager transaction handled', () => {
  it('carries the correlation id sent, the transaction, wallet and provider', async () => {
    const correlationId = `corr-${newId()}`;
    const submission = bet(ctx, wallet, '4321.87');
    secretAmounts(ctx, '3815.42');

    const response = await submit(ctx, submission, { [CORRELATION_ID]: correlationId });

    expect(response.status).toBe(200);
    expect(response.headers.get(CORRELATION_ID)).toBe(correlationId);
    const [handled] = linesOf(correlationId).filter(
      (record) => record.msg === 'wager transaction handled',
    );
    expect(handled).toEqual({
      level: 'info',
      time: expect.any(String),
      service: expect.any(String),
      hostname: expect.any(String),
      pid: expect.any(Number),
      correlationId,
      transactionId: response.body.transactionId,
      walletId: wallet.id,
      providerId: PROVIDER,
      externalTransactionId: submission.body.externalTransactionId,
      kind: 'BET',
      outcome: 'RESULT',
      status: 'PROCESSED',
      idempotentReplay: false,
      durationMs: expect.any(Number),
      msg: 'wager transaction handled',
    });
    const [completed] = linesOf(correlationId).filter(
      (record) => record.msg === 'request completed',
    );
    expect(completed).toMatchObject({
      method: 'POST',
      path: '/wagering/transactions',
      statusCode: 200,
    });
    expect(await eventCorrelationIds(String(response.body.transactionId))).toEqual([
      correlationId,
      correlationId,
    ]);
  });

  it('logs a replay, a rejection and an unknown wallet with their outcome', async () => {
    const original = bet(ctx, wallet, '1.11');
    await submit(ctx, original);
    const replayId = `corr-${newId()}`;
    const rejectedId = `corr-${newId()}`;
    const missingId = `corr-${newId()}`;

    await submit(ctx, original, { [CORRELATION_ID]: replayId });
    await submit(ctx, bet(ctx, wallet, '99999.99'), { [CORRELATION_ID]: rejectedId });
    await submit(ctx, bet(ctx, { id: newId(), playerId: newPlayerId(ctx) }, '2.22'), {
      [CORRELATION_ID]: missingId,
    });

    const handled = (correlationId: string) =>
      linesOf(correlationId).find((record) => record.msg === 'wager transaction handled');
    expect(handled(replayId)).toMatchObject({ outcome: 'RESULT', idempotentReplay: true });
    expect(handled(rejectedId)).toMatchObject({
      outcome: 'RESULT',
      status: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
    });
    expect(handled(missingId)).toMatchObject({ outcome: 'WALLET_NOT_FOUND' });
    expect(handled(missingId)).not.toContainKey('transactionId');
  });

  it('generates a correlation id when none is sent and uses it everywhere', async () => {
    const response = await submit(ctx, bet(ctx, wallet, '3.33'));
    const correlationId = response.headers.get(CORRELATION_ID) ?? '';

    expect(correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(linesOf(correlationId).map((record) => record.msg)).toEqual([
      'wager transaction handled',
      'request completed',
    ]);
    expect(await eventCorrelationIds(String(response.body.transactionId))).toEqual([
      correlationId,
      correlationId,
    ]);
  });

  it('ignores a correlation id outside the allowed form', async () => {
    const response = await submit(ctx, bet(ctx, wallet, '4.44'), {
      [CORRELATION_ID]: 'has spaces and {braces}',
    });

    expect(response.headers.get(CORRELATION_ID)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('wallet opened', () => {
  it('logs the wallet id and the outcome, with the correlation id', async () => {
    const correlationId = `corr-${newId()}`;
    secretAmounts(ctx, '6060.71');

    const response = await ctx.api.post(
      '/wallets',
      { playerId: newPlayerId(ctx), initialBalance: money('6060.71') },
      { [CORRELATION_ID]: correlationId },
    );

    expect(linesOf(correlationId).find((record) => record.msg === 'wallet opened')).toMatchObject({
      walletId: response.body.id,
      outcome: 'OPENED',
    });
  });
});

describe('request completed', () => {
  it('is written once per request, also when the request fails before reaching a route', async () => {
    const cases: [string, () => Promise<{ status: number }>, number][] = [
      [
        'malformed JSON',
        () =>
          ctx.api.request('POST', '/wallets', {
            raw: '{"playerId": ',
            headers: { [CORRELATION_ID]: 'corr-early-malformed' },
          }),
        400,
      ],
      [
        'a broken percent-encoding in the path',
        () => ctx.api.get('/wallets/%FF', { [CORRELATION_ID]: 'corr-early-path' }),
        400,
      ],
      [
        'a body over the limit',
        () =>
          ctx.api.request('POST', '/wagering/transactions', {
            raw: JSON.stringify({ gameId: 'g'.repeat(110 * 1024) }),
            headers: { [CORRELATION_ID]: 'corr-early-large', [IDEMPOTENCY_KEY]: 'k' },
          }),
        413,
      ],
      [
        'an unknown route',
        () => ctx.api.get('/no/such/route', { [CORRELATION_ID]: 'corr-early-route' }),
        404,
      ],
      [
        'a validation failure',
        () => ctx.api.post('/wallets', {}, { [CORRELATION_ID]: 'corr-early-invalid' }),
        400,
      ],
    ];

    for (const [label, send, status] of cases) {
      const response = await send();
      expect([label, response.status]).toEqual([label, status]);
    }

    const completed = (correlationId: string) =>
      linesOf(correlationId).filter((record) => record.msg === 'request completed');
    expect(completed('corr-early-malformed')).toEqual([
      expect.objectContaining({ method: 'POST', path: '/wallets', statusCode: 400 }),
    ]);
    expect(completed('corr-early-path')).toEqual([
      expect.objectContaining({ method: 'GET', path: '/wallets/%FF', statusCode: 400 }),
    ]);
    expect(completed('corr-early-large')).toEqual([
      expect.objectContaining({ method: 'POST', path: '/wagering/transactions', statusCode: 413 }),
    ]);
    expect(completed('corr-early-route')).toEqual([
      expect.objectContaining({ method: 'GET', path: '/no/such/route', statusCode: 404 }),
    ]);
    expect(completed('corr-early-invalid')).toEqual([
      expect.objectContaining({ method: 'POST', path: '/wallets', statusCode: 400 }),
    ]);
    // 4xx answers are not errors: besides the request line, one info line names the refusal by the
    // code of the error body, without its message or details.
    for (const [id, statusCode, code] of [
      ['corr-early-malformed', 400, 'MALFORMED_JSON'],
      ['corr-early-path', 400, 'INVALID_REQUEST'],
      ['corr-early-large', 413, 'PAYLOAD_TOO_LARGE'],
      ['corr-early-route', 404, 'ROUTE_NOT_FOUND'],
      ['corr-early-invalid', 400, 'INVALID_REQUEST'],
    ] as const) {
      await pollUntil(`the request line of ${id}`, async () =>
        completed(id).length > 0 ? true : undefined,
      );
      expect(linesOf(id).map((record) => [record.level, record.msg])).toEqual([
        ['info', 'request refused'],
        ['info', 'request completed'],
      ]);
      const [refused] = linesOf(id);
      expect(refused).toEqual({
        level: 'info',
        time: expect.any(String),
        service: expect.any(String),
        hostname: expect.any(String),
        pid: expect.any(Number),
        correlationId: id,
        statusCode,
        code,
        msg: 'request refused',
      });
    }
  });

  it('logs the path without the query string also when the middleware did not run', async () => {
    const marker = `MARKER${newId().replaceAll('-', '')}`;

    const response = await ctx.api.request('POST', `/wallets?secret=${marker}`, {
      raw: '{"playerId": ',
      headers: { [CORRELATION_ID]: 'corr-early-query' },
    });

    expect(response.status).toBe(400);
    const lines = linesOf('corr-early-query');
    // Written by the exception filter: the middleware's line would carry durationMs.
    expect(lines).toEqual([
      expect.objectContaining({ msg: 'request refused', statusCode: 400, code: 'MALFORMED_JSON' }),
      expect.objectContaining({ msg: 'request completed', path: '/wallets', statusCode: 400 }),
    ]);
    expect(lines[1]).not.toContainKey('durationMs');
    expect(ctx.logs.raw.filter((line) => line.includes(marker))).toEqual([]);
  });

  it('logs /health at debug also when the request fails before reaching a route', async () => {
    await ctx.api.request('POST', '/health/live?probe=1', {
      raw: '{"broken": ',
      headers: { [CORRELATION_ID]: 'corr-early-health' },
    });

    expect(linesOf('corr-early-health')).toEqual([
      expect.objectContaining({ level: 'debug', msg: 'request refused', code: 'MALFORMED_JSON' }),
      expect.objectContaining({
        level: 'debug',
        msg: 'request completed',
        path: '/health/live',
        statusCode: 400,
      }),
    ]);
  });

  it('logs the path without the query string', async () => {
    await ctx.api.get(`/wallets/${wallet.id}/ledger?limit=1`, {
      [CORRELATION_ID]: 'corr-query',
    });

    expect(linesOf('corr-query')).toEqual([
      expect.objectContaining({ path: `/wallets/${wallet.id}/ledger`, statusCode: 200 }),
    ]);
  });
});

describe('the sensitive-data check', () => {
  /** Writes without recording: these lines are planted on purpose, not output of the run. */
  class UnrecordedCapture extends LogCapture {
    override write(chunk: string): void {
      for (const line of chunk.split('\n')) {
        if (line !== '') {
          this.raw.push(line);
        }
      }
    }
  }

  function scan(...lines: object[]): () => number {
    const logs = new UnrecordedCapture();
    for (const line of lines) {
      logs.write(`${JSON.stringify(line)}\n`);
    }
    return () =>
      expectNoSensitiveLogs({
        ...ctx,
        logs,
        secretTexts: new Set(['player-secret']),
        secretAmounts: new Set(['12.34']),
      });
  }

  it('catches a player id anywhere, an amount in a string and a money field', () => {
    expect(scan({ msg: 'x', note: 'for player-secret' })).toThrow();
    expect(scan({ msg: 'x', detail: 'debited 12.34 BRL' })).toThrow();
    expect(scan({ msg: 'x', balance: 1 })).toThrow();
  });

  it('does not mistake numbers or the timestamp for amounts', () => {
    expect(scan({ msg: 'x', durationMs: 12.345, time: '2026-01-01T00:00:12.345Z' })()).toBe(1);
  });
});

describe('every wallet this file touched', () => {
  it('reconciles as consistent through the API and by SQL', async () => {
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
  });

  it('never logged a player id, amount, balance or key', () => {
    secretAmounts(ctx, '3814.31', '3810.98', '3806.54');
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(10);
  });
});
