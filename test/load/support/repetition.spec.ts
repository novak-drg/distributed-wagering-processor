import { afterAll, describe, expect, test } from 'bun:test';
import { findClosedPort } from '../../integration/support/app-factory.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import { parsePrometheusText } from '../../integration/support/prometheus-text.ts';
import type { ClosedLoopResult } from './closed-loop.ts';
import type { LoadInstance } from './instances.ts';
import {
  answeredProcessed,
  clientAnswerOf,
  errorRateOf,
  externalTransactionIdOf,
  hotClientsReportOf,
  hotWindowChecks,
  idempotencyKeyOf,
  metricsNotRead,
  networkErrorName,
  postTransaction,
  readWindowMetrics,
  requestRecordOf,
  sentFieldsOf,
  windowChecks,
  windowMetricsOf,
} from './repetition.ts';

describe('windowMetricsOf', () => {
  const families = (failures: number, duplicates: number, retries: number): string =>
    [
      '# HELP transient_failures_total help',
      '# TYPE transient_failures_total counter',
      `transient_failures_total{reason="LOCK_TIMEOUT"} ${failures}`,
      '# HELP duplicate_deliveries_total help',
      '# TYPE duplicate_deliveries_total counter',
      `duplicate_deliveries_total ${duplicates}`,
      '# HELP queue_message_retries_total help',
      '# TYPE queue_message_retries_total counter',
      `queue_message_retries_total{reason="TRANSIENT_FAILURE"} ${retries}`,
      '',
    ].join('\n');
  const scrape = (text: string) => ({ perInstance: [parsePrometheusText(text)] });

  test('takes the conflicts, the queue counters and the gauge maxima of the window', () => {
    const metrics = windowMetricsOf(scrape(families(1, 2, 0)), scrape(families(4, 7, 1)), {
      samples: [
        { atMs: 0, pending: 12, oldestAgeSeconds: 0.2 },
        { atMs: 1000, pending: 40, oldestAgeSeconds: 0.9 },
        { atMs: 2000, pending: 25, oldestAgeSeconds: 1.4 },
      ],
      missing: 1,
    });
    expect(metrics.transientFailures).toEqual({ LOCK_TIMEOUT: 3 });
    expect(metrics.queue).toMatchObject({ duplicateDeliveries: 5, deadLettered: 0, retries: 1 });
    expect(metrics.pendingMax).toBe(40);
    expect(metrics.oldestAgeMaxSeconds).toBe(1.4);
    expect(metrics.gaugeSeries).toHaveLength(3);
    expect(metrics.lockWait).toEqual({ bounds: [], cumulative: [], sum: 0, count: 0 });
    expect(metrics.checks).toEqual([
      {
        name: 'instance metrics read',
        passed: true,
        detail:
          '1 instances scraped when the interval opened and once quiet after it; 3 gauge readings, 1 missing',
      },
    ]);
  });

  test('without gauge readings the maxima are NaN; nothing read is a failing check', () => {
    const empty = windowMetricsOf(scrape(families(0, 0, 0)), scrape(families(0, 0, 0)), {
      samples: [],
      missing: 0,
    });
    expect(empty.pendingMax).toBeNaN();
    const notRead = metricsNotRead('a scrape failed');
    expect(notRead.checks).toEqual([
      { name: 'instance metrics read', passed: false, detail: 'a scrape failed' },
    ]);
    expect(notRead.queue.duplicateDeliveries).toBeNaN();
  });
});

describe('externalTransactionIdOf', () => {
  test('tells apart the two blocks of one scenario in the same instance group', () => {
    const parts = { scenario: 'distinct', instances: 1, repetition: 1, worker: 0, iteration: 7 };
    const oneClient = externalTransactionIdOf({ ...parts, scenario: 'distinct', concurrency: 1 });
    const manyClients = externalTransactionIdOf({
      ...parts,
      scenario: 'distinct',
      concurrency: 32,
    });
    expect(oneClient).toBe('distinct-1-1-1-0-7');
    expect(manyClients).toBe('distinct-1-32-1-0-7');
    expect(idempotencyKeyOf('load-1a2b3c4d', oneClient)).toBe('load-1a2b3c4d:distinct-1-1-1-0-7');
  });
});

describe('postTransaction', () => {
  // A stand-in for POST /wagering/transactions that answers by the key it is sent.
  const seen: { key: string | null; body: unknown }[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const key = request.headers.get('Idempotency-Key');
      seen.push({ key, body: await request.json() });
      if (key === 'p:rejected') {
        return Response.json(
          { transactionId: 'tx-2', status: 'REJECTED', failureCode: 'INSUFFICIENT_FUNDS' },
          { status: 422 },
        );
      }
      if (key === 'p:text') {
        return new Response('not json', { status: 502 });
      }
      return Response.json({ transactionId: 'tx-1', status: 'PROCESSED', idempotentReplay: false });
    },
  });
  afterAll(() => server.stop(true));
  const baseUrl = `http://127.0.0.1:${server.port}`;

  test('sends the key and the body and reads the answer', async () => {
    const answer = await postTransaction(baseUrl, { key: 'p:ok', body: { kind: 'BET' } });
    expect(seen.at(-1)).toEqual({ key: 'p:ok', body: { kind: 'BET' } });
    expect(answer).toEqual({
      status: 200,
      body: { transactionId: 'tx-1', status: 'PROCESSED', idempotentReplay: false },
    });
    expect(requestRecordOf(answer)).toEqual({ status: 200 });
    expect(clientAnswerOf({ key: 'p:ok', body: {} }, 'ok', answer)).toEqual({
      key: 'p:ok',
      externalTransactionId: 'ok',
      status: 200,
      transactionId: 'tx-1',
      transactionStatus: 'PROCESSED',
    });
  });

  test('a rejection is recorded by its failure code', async () => {
    const answer = await postTransaction(baseUrl, { key: 'p:rejected', body: {} });
    expect(requestRecordOf(answer)).toEqual({ status: 422, code: 'INSUFFICIENT_FUNDS' });
    expect(clientAnswerOf({ key: 'p:rejected', body: {} }, 'rejected', answer)).toMatchObject({
      status: 422,
      transactionStatus: 'REJECTED',
      failureCode: 'INSUFFICIENT_FUNDS',
    });
  });

  test('a body that is not JSON keeps the status', async () => {
    expect(await postTransaction(baseUrl, { key: 'p:text', body: {} })).toEqual({ status: 502 });
  });

  test('a network error is status 0 with the error name, and never throws', async () => {
    const port = await findClosedPort();
    const answer = await postTransaction(`http://127.0.0.1:${port}`, { key: 'p:x', body: {} });
    expect(answer.status).toBe(0);
    expect(answer.body).toBeUndefined();
    expect(answer.errorName).toMatch(/^[A-Za-z]*Error/);
    expect(requestRecordOf(answer)).toEqual({ status: 0, code: answer.errorName });
  });
});

describe('networkErrorName', () => {
  test('adds a short code to the name and leaves out anything else', () => {
    const refused = Object.assign(new TypeError('refused'), { code: 'ECONNREFUSED' });
    expect(networkErrorName(refused)).toBe('TypeError:ECONNREFUSED');
    const numeric = Object.assign(new Error('timeout'), { name: 'TimeoutError', code: 23 });
    expect(networkErrorName(numeric)).toBe('TimeoutError');
    expect(networkErrorName('text')).toBe('string');
  });
});

describe('errorRateOf', () => {
  test('is the share of statuses the scenario does not expect', () => {
    expect(errorRateOf({ '200': 90, '409': 5, '503': 5 }, new Set([200, 409]))).toBe(0.05);
    expect(errorRateOf({ '200': 10 }, new Set([200]))).toBe(0);
    // Without any request there is no rate: absent, never 0.
    expect(errorRateOf({}, new Set([200]))).toBeUndefined();
  });
});

describe('readWindowMetrics', () => {
  // A stand-in for an instance whose LOCK_TIMEOUT counter the test moves between scrapes.
  let lockTimeouts = 0;
  let scrapes = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch() {
      scrapes += 1;
      return new Response(
        [
          '# HELP transient_failures_total help',
          '# TYPE transient_failures_total counter',
          `transient_failures_total{reason="LOCK_TIMEOUT"} ${lockTimeouts}`,
          '# HELP outbox_pending_messages help',
          '# TYPE outbox_pending_messages gauge',
          'outbox_pending_messages 3',
          '# HELP outbox_oldest_pending_age_seconds help',
          '# TYPE outbox_oldest_pending_age_seconds gauge',
          'outbox_oldest_pending_age_seconds 0.5',
          '',
        ].join('\n'),
      );
    },
  });
  afterAll(() => server.stop(true));
  const instance: LoadInstance = {
    name: 'fake-instance',
    pid: 0,
    baseUrl: `http://127.0.0.1:${server.port}`,
    logFile: '',
    running: true,
    kill: async () => {},
  };

  test('opened() waits for the opening scrape without taking it early', async () => {
    lockTimeouts = 0;
    scrapes = 0;
    const started = performance.now();
    const reading = readWindowMetrics([instance], { startDelayMs: 100, gaugesEndDelayMs: 100 });
    await reading.opened();
    expect(performance.now() - started).toBeGreaterThanOrEqual(90);
    expect(scrapes).toBeGreaterThanOrEqual(1);
    await reading.stop();
  });

  test('the closing scrape is taken when the result is asked: what came after the window counts', async () => {
    lockTimeouts = 1;
    scrapes = 0;
    const reading = readWindowMetrics([instance], { startDelayMs: 0, gaugesEndDelayMs: 0 });
    await reading.opened();
    // The window is over: its only gauge reading is done.
    await pollUntil('the gauge reading', async () => (scrapes >= 2 ? true : undefined), {
      timeoutMs: 5_000,
      intervalMs: 10,
    });
    // A lock timeout of a request of the window, answered after it, before the system was quiet.
    lockTimeouts = 4;
    const metrics = await reading.result();
    expect(metrics.transientFailures).toEqual({ LOCK_TIMEOUT: 3 });
    expect(metrics.gaugeSeries).toHaveLength(1);
    expect(metrics.checks[0]?.passed).toBe(true);
  });
});

describe('windowChecks', () => {
  const loop = (started: number, succeeded: number): ClosedLoopResult => ({
    windowMs: 1000,
    windowStartMs: 0,
    windowEndMs: 1000,
    samplesMs: new Float64Array(started).fill(10),
    byStatus: {},
    byCode: {},
    succeeded,
    completedInWindow: started,
    httpRequestsCompletedInWindow: started,
    completedPerSecond: [started],
    inFlightAtEnd: 0,
    generatorCpuPercent: 1,
    requestsSent: started,
  });

  test('half of the requests started in the window must have the success they expect', () => {
    const [, half] = windowChecks(loop(10, 5));
    expect(half).toEqual({
      name: 'requests answered as expected',
      passed: true,
      detail:
        '5 of 10 requests started in the window had the success their operation expects; at least 50% required',
    });
    expect(windowChecks(loop(10, 4))[1]?.passed).toBe(false);
  });

  test('a server that answers every request with 503 fails, whatever the statuses expected', () => {
    // A 503 never counts as a success, so nothing succeeded.
    const checks = windowChecks(loop(5000, 0));
    expect(checks.map((check) => check.passed)).toEqual([true, false]);
  });

  test('a window without any request fails both checks', () => {
    const checks = windowChecks(loop(0, 0));
    expect(checks.map((check) => check.passed)).toEqual([false, false]);
    expect(checks[1]?.detail).toStartWith('not exercised: ');
  });

  test('the hot wallet clients have their own window checks, named apart', () => {
    expect(hotWindowChecks(loop(10, 4))).toEqual([
      {
        name: 'requests in the window (hot wallet)',
        passed: true,
        detail:
          '10 started in the window (latency and outcomes), 10 finished in it (throughput), 0 in flight at its end, 10 sent',
      },
      {
        name: 'requests answered as expected (hot wallet)',
        passed: false,
        detail:
          '4 of 10 requests started in the window had the success their operation expects; at least 50% required',
      },
    ]);
  });

  test("the hot wallet clients' report keeps their requests apart: rate, latency, statuses, codes", () => {
    const hot = hotClientsReportOf(
      60,
      {
        ...loop(4, 3),
        windowMs: 2000,
        samplesMs: Float64Array.from([10, 20, 30, 5000]),
        byStatus: { '200': 3, '503': 1 },
        byCode: { TEMPORARILY_UNAVAILABLE: 1 },
        completedInWindow: 3,
        inFlightAtEnd: 1,
      },
      new Set([200]),
    );
    expect(hot).toEqual({
      concurrency: 60,
      throughputPerSecond: 1.5,
      latency: { count: 4, p50: 20, p95: 5000, p99: 5000, max: 5000, mean: 1265 },
      byStatus: { '200': 3, '503': 1 },
      byCode: { TEMPORARILY_UNAVAILABLE: 1 },
      errorRate: 0.25,
      completedInWindow: 3,
      inFlightAtEnd: 1,
    });
  });

  test('only 200 PROCESSED is the success of a new BET', () => {
    expect(answeredProcessed({ status: 200, body: { status: 'PROCESSED' } })).toBe(true);
    expect(answeredProcessed({ status: 200, body: { status: 'REJECTED' } })).toBe(false);
    expect(answeredProcessed({ status: 503, body: { code: 'TEMPORARILY_UNAVAILABLE' } })).toBe(
      false,
    );
    expect(answeredProcessed({ status: 0, errorName: 'TypeError' })).toBe(false);
  });
});

describe('sentFieldsOf', () => {
  test('the kind, wallet and amount a body asks for', () => {
    expect(
      sentFieldsOf({ kind: 'BET', walletId: 'w1', money: { amount: '1.00', currency: 'BRL' } }),
    ).toEqual({ kind: 'BET', walletId: 'w1', amount: '1.00' });
    expect(sentFieldsOf({})).toBeUndefined();
  });
});
