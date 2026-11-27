import { afterAll, describe, expect, test } from 'bun:test';
import { findClosedPort } from '../../integration/support/app-factory.ts';
import { parsePrometheusText } from '../../integration/support/prometheus-text.ts';
import {
  clientAnswerOf,
  errorRateOf,
  externalTransactionIdOf,
  idempotencyKeyOf,
  metricsNotRead,
  networkErrorName,
  postTransaction,
  requestRecordOf,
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
        detail: '1 instances scraped at both edges of the window; 3 gauge readings, 1 missing',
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
    expect(errorRateOf({}, new Set([200]))).toBe(0);
  });
});
