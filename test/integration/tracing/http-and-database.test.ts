import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import {
  ApiClient,
  type ApiContext,
  type ApiResponse,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  holdWalletLocks,
  newPlayerId,
  openWalletViaApi,
  secretAmounts,
  submit,
  waitForLockWaiters,
} from '../api/support.ts';
import { LogCapture, type LogRecord, type RunningApp, startApp } from '../support/app-factory.ts';
import { createTestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import {
  childrenOf,
  durationMs,
  endMs,
  findSpanLeaks,
  installTestTracing,
  namesOf,
  newTraceparent,
  spanIdOf,
  spansOfTrace,
  type TestTracing,
  type Traceparent,
  tracedConfig,
  traceIdOf,
} from '../support/tracing.ts';

// The application over HTTP with tracing on and the spans kept in memory: one SERVER span per
// request, one span per runner transaction under it, one per statement under that, and the trace
// ids in the log lines written inside them.

/** The statements of a BET, in order, as the application sends them. */
const BET_STATEMENTS = [
  'START',
  'SELECT',
  'SELECT wager_transactions',
  'SELECT wallets',
  'SELECT wager_transactions',
  'SELECT wager_transactions',
  'INSERT wager_transactions',
  'UPDATE wallets',
  'INSERT wallet_ledger_entries',
  'INSERT system_ledger_entries',
  'INSERT outbox_messages',
  'COMMIT',
];

const STATEMENT_ATTRIBUTES = new Set(['db.system.name', 'db.operation.name', 'db.collection.name']);

let tracing: TestTracing;
let ctx: ApiContext;
/** Texts no span may hold beyond those of the logs: wallet ids (a path carries them) and bodies. */
const spanOnlySecrets = new Set<string>();

/** startApi with tracing on in the configuration. */
async function startTracedApi(): Promise<ApiContext> {
  const db = await createTestDatabase();
  const logs = new LogCapture();
  let app: RunningApp;
  try {
    app = await startApp(tracedConfig({ DATABASE_NAME: db.name }), { logs });
  } catch (error) {
    await db.drop();
    throw error;
  }
  return {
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
}

beforeAll(async () => {
  tracing = installTestTracing();
  try {
    ctx = await startTracedApi();
  } catch (error) {
    await tracing.uninstall();
    throw error;
  }
});

afterAll(async () => {
  try {
    await ctx?.close();
  } finally {
    await tracing?.uninstall();
  }
});

function serverSpanOf(caller: Traceparent): Promise<ReadableSpan> {
  return tracing.waitForSpan(
    `the SERVER span of trace ${caller.traceId}`,
    (span) => traceIdOf(span) === caller.traceId && span.kind === SpanKind.SERVER,
  );
}

/** The only child of `parent`; fails unless there is exactly one, with that name. */
function onlyChild(parent: ReadableSpan, name: string): ReadableSpan {
  const children = childrenOf(tracing.spans(), parent);
  expect(namesOf(children)).toEqual([name]);
  return children[0] as ReadableSpan;
}

/** The lines with `msg` and this correlation id, polled until there is one. */
function linesOf(message: string, correlationId: string): Promise<LogRecord[]> {
  return pollUntil(
    `"${message}" of ${correlationId}`,
    async () => {
      const lines = ctx.logs
        .withMessage(message)
        .filter((line) => line.correlationId === correlationId);
      return lines.length > 0 ? lines : undefined;
    },
    { timeoutMs: 10_000, intervalMs: 10 },
  );
}

describe('a bet over HTTP', () => {
  it("continues the caller's trace: the SERVER span, the transaction and its statements", async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    spanOnlySecrets.add(wallet.id);
    secretAmounts(ctx, '75.00');
    const submission = bet(ctx, wallet, '25.00');
    spanOnlySecrets.add(JSON.stringify(submission.body));
    const caller = newTraceparent();

    const response = await submit(ctx, submission, { traceparent: caller.header });

    expect(response.status).toBe(200);
    const server = await serverSpanOf(caller);
    expect(server.name).toBe('POST /wagering/transactions');
    expect(server.parentSpanContext).toMatchObject({ spanId: caller.spanId, isRemote: true });
    expect(server.attributes).toEqual({
      'http.request.method': 'POST',
      'http.route': '/wagering/transactions',
      'http.response.status_code': 200,
    });
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.instrumentationScope.name).toBe('wagering.http');

    const transaction = onlyChild(server, 'db transaction');
    expect(transaction.kind).toBe(SpanKind.INTERNAL);
    expect(transaction.attributes).toEqual({});
    expect(transaction.status.code).toBe(SpanStatusCode.UNSET);

    const statements = childrenOf(tracing.spans(), transaction);
    expect(namesOf(statements)).toEqual(BET_STATEMENTS);
    for (const statement of statements) {
      expect(statement.kind).toBe(SpanKind.CLIENT);
      expect(statement.status.code).toBe(SpanStatusCode.UNSET);
      expect(statement.attributes['db.system.name']).toBe('postgresql');
      expect(
        Object.keys(statement.attributes).filter((key) => !STATEMENT_ATTRIBUTES.has(key)),
      ).toEqual([]);
      expect(childrenOf(tracing.spans(), statement)).toEqual([]);
    }
    expect(statements[3]?.attributes).toEqual({
      'db.system.name': 'postgresql',
      'db.operation.name': 'SELECT',
      'db.collection.name': 'wallets',
    });
    // Nothing else in the trace: the server span, the transaction and its statements.
    expect(spansOfTrace(tracing.spans(), caller.traceId)).toHaveLength(2 + BET_STATEMENTS.length);
  });

  it('writes the trace and the span in the lines logged inside the request', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    spanOnlySecrets.add(wallet.id);
    secretAmounts(ctx, '90.00');
    const caller = newTraceparent();
    const correlationId = `traced-${newId()}`;

    const response = await submit(ctx, bet(ctx, wallet, '10.00'), {
      traceparent: caller.header,
      'x-correlation-id': correlationId,
    });

    expect(response.status).toBe(200);
    const server = await serverSpanOf(caller);
    const ids = { traceId: caller.traceId, spanId: spanIdOf(server) };
    expect(await linesOf('wager transaction handled', correlationId)).toEqual([
      expect.objectContaining({ ...ids, walletId: wallet.id, status: 'PROCESSED' }),
    ]);
    expect(await linesOf('request completed', correlationId)).toEqual([
      expect.objectContaining({ ...ids, path: '/wagering/transactions', statusCode: 200 }),
    ]);
  });

  it('starts a trace of its own without a traceparent, found from the trace id of its line', async () => {
    const correlationId = `wallet-${newId()}`;
    const playerId = newPlayerId(ctx);
    secretAmounts(ctx, '12.34');

    const response = await ctx.api.post(
      '/wallets',
      { playerId, initialBalance: { amount: '12.34', currency: 'BRL' } },
      { 'x-correlation-id': correlationId },
    );

    expect(response.status).toBe(201);
    spanOnlySecrets.add(String(response.body.id));
    const [line] = await linesOf('request completed', correlationId);
    const traceId = String(line?.traceId);
    const server = await tracing.waitForSpan(
      'the SERVER span of the wallet',
      (span) => traceIdOf(span) === traceId && span.kind === SpanKind.SERVER,
    );
    expect(server.name).toBe('POST /wallets');
    expect(server.parentSpanContext).toBeUndefined();
    expect(line?.spanId).toBe(spanIdOf(server));
    expect(server.attributes['http.response.status_code']).toBe(201);
    const statements = namesOf(childrenOf(tracing.spans(), onlyChild(server, 'db transaction')));
    expect(statements[0]).toBe('START');
    expect(statements).toContain('INSERT wallets');
    expect(statements.at(-1)).toBe('COMMIT');
  });
});

describe('the polled paths', () => {
  it('make no span, and their lines carry no trace', async () => {
    const before = tracing.spans().length;

    const ready = await ctx.api.get('/health/ready', { 'x-correlation-id': 'untraced-ready' });
    const live = await ctx.api.get('/health/live', { 'x-correlation-id': 'untraced-live' });
    const metrics = await fetch(`${ctx.app.baseUrl}/metrics`, {
      headers: { 'x-correlation-id': 'untraced-metrics' },
    });
    await metrics.text();

    expect([ready.status, live.status, metrics.status]).toEqual([200, 200, 200]);
    // A traced request after them: once its span is in, theirs would be in too.
    const marker = newTraceparent();
    expect((await ctx.api.get(`/wallets/${newId()}`, { traceparent: marker.header })).status).toBe(
      404,
    );
    const server = await serverSpanOf(marker);
    expect(server.name).toBe('GET /wallets/:walletId');
    expect(
      tracing
        .spans()
        .slice(before)
        .filter((span) => traceIdOf(span) !== marker.traceId),
    ).toEqual([]);
    for (const correlationId of ['untraced-ready', 'untraced-live', 'untraced-metrics']) {
      await linesOf('request completed', correlationId);
      const lines = ctx.logs.records.filter((record) => record.correlationId === correlationId);
      expect(lines).toEqual([
        expect.objectContaining({ msg: 'request completed', level: 'debug' }),
      ]);
      expect(lines[0]).not.toHaveProperty('traceId');
      expect(lines[0]).not.toHaveProperty('spanId');
    }
  });
});

describe('a bet waiting for the wallet lock', () => {
  it('spends the wait inside SELECT wallets, which ends after the lock is released', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    spanOnlySecrets.add(wallet.id);
    secretAmounts(ctx, '95.00');
    const caller = newTraceparent();
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    let pending: Promise<ApiResponse> | undefined;
    let waitSeenAt = Number.NaN;
    let releasedAt = { perf: Number.NaN, epoch: Number.NaN };
    try {
      pending = submit(ctx, bet(ctx, wallet, '5.00'), { traceparent: caller.header });
      await waitForLockWaiters(ctx.db.orm, holder.pid, { waiting: 1, blockedByHolder: 1 });
      waitSeenAt = performance.now();
    } finally {
      releasedAt = { perf: performance.now(), epoch: Date.now() };
      await holder.release();
    }

    expect((await pending).status).toBe(200);
    const server = await serverSpanOf(caller);
    const statements = childrenOf(tracing.spans(), onlyChild(server, 'db transaction'));
    expect(namesOf(statements)).toEqual(BET_STATEMENTS);
    const lockedRead = statements[3] as ReadableSpan;
    expect(lockedRead.name).toBe('SELECT wallets');
    // Started before PostgreSQL showed it waiting, ended after the release began: the whole wait.
    expect(durationMs(lockedRead)).toBeGreaterThanOrEqual(releasedAt.perf - waitSeenAt);
    // A span's clock starts from Date.now(), in whole milliseconds.
    expect(endMs(lockedRead)).toBeGreaterThan(releasedAt.epoch - 1);
    expect(lockedRead.status.code).toBe(SpanStatusCode.UNSET);
  });
});

describe('a bet whose lock wait runs out', () => {
  const LOCK_TIMEOUT_MS = 200;
  let strict: ApiContext;

  beforeAll(async () => {
    const logs = new LogCapture();
    const app = await startApp(tracedConfig({ DATABASE_NAME: ctx.db.name }), {
      logs,
      transactionRunnerOptions: {
        lockTimeoutMs: LOCK_TIMEOUT_MS,
        statementTimeoutMs: 5_000,
        idleInTransactionTimeoutMs: 10_000,
      },
    });
    strict = { ...ctx, app, api: new ApiClient(app.baseUrl), logs, close: () => app.close() };
  });

  afterAll(async () => {
    await strict?.close();
  });

  it('marks the statement, the transaction and the 503 as errors, with codes only', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    spanOnlySecrets.add(wallet.id);
    const caller = newTraceparent();
    const holder = await holdWalletLocks(ctx.db.orm, [wallet.id]);
    let response: ApiResponse;
    try {
      response = await submit(strict, bet(ctx, wallet, '15.00'), { traceparent: caller.header });
    } finally {
      await holder.release();
    }

    expect(response.status).toBe(503);
    const server = await serverSpanOf(caller);
    expect(server.name).toBe('POST /wagering/transactions');
    expect(server.attributes['http.response.status_code']).toBe(503);
    expect(server.status.code).toBe(SpanStatusCode.ERROR);
    const transaction = onlyChild(server, 'db transaction');
    expect(transaction.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(transaction.attributes).toEqual({ 'error.type': 'LOCK_TIMEOUT' });
    const statements = childrenOf(tracing.spans(), transaction);
    expect(namesOf(statements)).toEqual([
      'START',
      'SELECT',
      'SELECT wager_transactions',
      'SELECT wallets',
      'ROLLBACK',
    ]);
    const lockedRead = statements[3] as ReadableSpan;
    expect(lockedRead.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(lockedRead.attributes['error.type']).toBe('55P03');
    expect(durationMs(lockedRead)).toBeGreaterThanOrEqual(LOCK_TIMEOUT_MS - 1);
    for (const span of [server, transaction, ...statements]) {
      expect(span.events).toEqual([]);
    }
  });
});

describe('every span of this file', () => {
  it('names a span that was recorded in every line that has a trace id', () => {
    const recorded = new Set(tracing.spans().map((span) => `${traceIdOf(span)}/${spanIdOf(span)}`));
    const traced = ctx.logs.records.filter((record) => record.traceId !== undefined);
    expect(traced.length).toBeGreaterThan(0);
    expect(
      traced.filter(
        (record) => !recorded.has(`${String(record.traceId)}/${String(record.spanId)}`),
      ),
    ).toEqual([]);
  });

  it('logged nothing sensitive and left every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(5);
  });

  it('holds no player id, amount, balance, key, wallet id, body or statement text', () => {
    const spans = tracing.spans();
    expect(spans.length).toBeGreaterThan(40);
    const leaks = findSpanLeaks(spans, {
      texts: new Set([...ctx.secretTexts, ...spanOnlySecrets]),
      amounts: ctx.secretAmounts,
    });
    expect(leaks.map((leak) => `${leak.reason} in: ${leak.line}`)).toEqual([]);
  });
});
