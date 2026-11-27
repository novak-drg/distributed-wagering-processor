import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { HttpLoggingMiddleware, type HttpRequest } from '../logging/http-logging.middleware.ts';
import { createLogger } from '../logging/logger.ts';
import { HttpTracingMiddleware, isUntracedPath, matchedRoute } from './http-tracing.middleware.ts';
import { registerTracing } from './tracing-sdk.ts';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const PARENT_SPAN_ID = 'b7ad6b7169203331';
const TRACEPARENT = `00-${TRACE_ID}-${PARENT_SPAN_ID}-01`;
const WALLET_ID = '0195f3c2-wallet-id-in-path';

type FakeResponse = ServerResponse & EventEmitter & { writableFinished: boolean };

function fakeResponse(): FakeResponse {
  return Object.assign(new EventEmitter(), {
    statusCode: 200,
    writableFinished: false,
    setHeader: () => undefined,
  }) as unknown as FakeResponse;
}

type FakeRequest = HttpRequest & { route?: { path?: unknown } };

function fakeRequest(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  route?: string,
) {
  return {
    method,
    url: path,
    originalUrl: path,
    headers,
    ...(route === undefined ? {} : { route: { path: route } }),
  } as unknown as FakeRequest;
}

/** The response ends as Express ends it: the route matched, then 'finish'. */
function finish(res: FakeResponse, statusCode: number): void {
  res.statusCode = statusCode;
  res.writableFinished = true;
  res.emit('finish');
  res.emit('close');
}

function spanText(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    events: span.events,
    status: span.status,
    links: span.links,
  });
}

describe('isUntracedPath', () => {
  it.each([
    ['/health', true],
    ['/health/ready', true],
    ['/health/live', true],
    ['/metrics', true],
    ['/metrics/', true],
    ['/metrics/x', true],
    ['/metricsx', false],
    ['/wallets', false],
    ['/wagering/transactions', false],
    ['', false],
  ] as const)('%p is untraced: %p', (path, expected) => {
    expect(isUntracedPath(path)).toBe(expected);
  });
});

describe('matchedRoute', () => {
  it.each([
    ['/wallets/:walletId', '/wallets/:walletId'],
    ['/wagering/transactions', '/wagering/transactions'],
    ['/files/{*path}', '/files/{*path}'],
    ['/', '/'],
    ['/{*all}', undefined],
    ['{*all}', undefined],
    ['/{*path}', undefined],
    ['/*splat', undefined],
    ['*', undefined],
    ['/*', undefined],
    ['(.*)', undefined],
    ['/(.*)', undefined],
  ] as const)('%p gives %p', (path, expected) => {
    expect(matchedRoute(fakeRequest('GET', '/x', {}, path))).toBe(expected);
  });

  it('gives nothing without a route or with a route without a text path', () => {
    expect(matchedRoute(fakeRequest('GET', '/x'))).toBeUndefined();
    const req = fakeRequest('GET', '/x');
    req.route = { path: /x/ };
    expect(matchedRoute(req)).toBeUndefined();
  });
});

describe('HttpTracingMiddleware', () => {
  let exporter: InMemorySpanExporter;
  let handle: ReturnType<typeof registerTracing> | undefined;
  const middleware = new HttpTracingMiddleware();

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    handle = registerTracing({ serviceName: 'test', exporter, batch: false });
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  it('makes no span for the health checks and the metrics scrape', () => {
    for (const path of ['/health/ready', '/metrics', '/metrics?x=1']) {
      const res = fakeResponse();
      let called = false;
      middleware.use(fakeRequest('GET', path, { traceparent: TRACEPARENT }), res, () => {
        called = true;
        expect(trace.getActiveSpan()).toBeUndefined();
      });
      finish(res, 200);

      expect(called).toBe(true);
    }
    expect(exporter.getFinishedSpans()).toEqual([]);
  });

  it('continues the caller traceparent and names the span after the route on finish', () => {
    const req = fakeRequest('POST', `/wallets/${WALLET_ID}/transactions?token=secret`, {
      traceparent: TRACEPARENT,
    });
    const res = fakeResponse();
    let activeInHandler: string | undefined;

    middleware.use(req, res, () => {
      activeInHandler = trace.getActiveSpan()?.spanContext().spanId;
    });
    req.route = { path: '/wallets/:walletId/transactions' };
    finish(res, 201);

    const [span] = exporter.getFinishedSpans();
    expect(exporter.getFinishedSpans()).toHaveLength(1);
    expect(span?.name).toBe('POST /wallets/:walletId/transactions');
    expect(span?.kind).toBe(SpanKind.SERVER);
    expect(span?.spanContext().traceId).toBe(TRACE_ID);
    expect(span?.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(activeInHandler).toBe(span?.spanContext().spanId);
    expect(span?.attributes).toEqual({
      'http.request.method': 'POST',
      'http.route': '/wallets/:walletId/transactions',
      'http.response.status_code': 201,
    });
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
    expect(spanText(span as ReadableSpan)).not.toContain(WALLET_ID);
    expect(spanText(span as ReadableSpan)).not.toContain('secret');
  });

  it('starts a trace of its own without a traceparent, and ignores an invalid one', () => {
    const withoutContext: Record<string, string>[] = [{}, { traceparent: 'garbage' }];
    for (const headers of withoutContext) {
      const res = fakeResponse();
      middleware.use(fakeRequest('GET', '/wallets', headers), res, () => undefined);
      finish(res, 200);
    }

    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.parentSpanContext).toBeUndefined();
      expect(span.name).toBe('GET');
    }
  });

  it('keeps only the method in the name when no route matched', () => {
    const res = fakeResponse();
    middleware.use(fakeRequest('GET', `/nowhere/${WALLET_ID}`), res, () => undefined);
    finish(res, 404);

    const [span] = exporter.getFinishedSpans();
    expect(span?.name).toBe('GET');
    expect(span?.attributes['http.route']).toBeUndefined();
    expect(span?.attributes['http.response.status_code']).toBe(404);
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('keeps only the method when the route left is the catch-all of a middleware', () => {
    // As Express leaves it when no route matched: the mount of MikroORM's request context.
    for (const [method, mount] of [
      ['GET', '/{*all}'],
      ['DELETE', '/{*path}'],
      ['BREW', '*'],
    ] as const) {
      const req = fakeRequest(method, `/nowhere/${WALLET_ID}?x=1`);
      req.route = { path: mount };
      const res = fakeResponse();
      middleware.use(req, res, () => undefined);
      finish(res, 404);
    }

    const spans = exporter.getFinishedSpans();
    expect(spans.map((span) => span.name)).toEqual(['GET', 'DELETE', '_OTHER']);
    for (const span of spans) {
      expect(span.attributes['http.route']).toBeUndefined();
      expect(span.attributes['http.response.status_code']).toBe(404);
    }
  });

  it('names the span after the route that matched after the catch-all', () => {
    const req = fakeRequest('GET', `/wallets/${WALLET_ID}`);
    req.route = { path: '/{*all}' };
    const res = fakeResponse();

    middleware.use(req, res, () => undefined);
    req.route = { path: '/wallets/:walletId' };
    finish(res, 200);

    expect(exporter.getFinishedSpans()[0]?.name).toBe('GET /wallets/:walletId');
  });

  it('records a server error as ERROR, a client error not', () => {
    for (const statusCode of [500, 503, 400, 409]) {
      const res = fakeResponse();
      middleware.use(fakeRequest('POST', '/wagering/transactions'), res, () => undefined);
      finish(res, statusCode);
    }

    expect(exporter.getFinishedSpans().map((span) => span.status.code)).toEqual([
      SpanStatusCode.ERROR,
      SpanStatusCode.ERROR,
      SpanStatusCode.UNSET,
      SpanStatusCode.UNSET,
    ]);
  });

  it('ends a request closed before it finished as aborted', () => {
    const res = fakeResponse();
    middleware.use(fakeRequest('POST', '/wagering/transactions'), res, () => undefined);
    res.emit('close');

    const [span] = exporter.getFinishedSpans();
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes['error.type']).toBe('aborted');
    expect(span?.attributes['http.response.status_code']).toBeUndefined();
  });

  it('records an unknown method as _OTHER', () => {
    const res = fakeResponse();
    middleware.use(fakeRequest('BREW', '/wallets'), res, () => undefined);
    finish(res, 405);

    expect(exporter.getFinishedSpans()[0]?.name).toBe('_OTHER');
  });

  it('writes the request completed line of the logging middleware inside the trace', () => {
    const lines: Record<string, unknown>[] = [];
    const logger = createLogger(
      { logLevel: 'debug', serviceName: 'test', tracing: { enabled: true, otlpEndpoint: 'x' } },
      { write: (chunk: string) => void lines.push(JSON.parse(chunk)) },
    );
    const logging = new HttpLoggingMiddleware(logger);
    const req = fakeRequest('GET', '/wallets', { traceparent: TRACEPARENT });
    const res = fakeResponse();

    middleware.use(req, res, () => logging.use(req, res, () => undefined));
    // 'finish' outside any context, as the server may emit it.
    finish(res, 200);

    const [span] = exporter.getFinishedSpans();
    const completed = lines.find((line) => line.msg === 'request completed');
    expect(completed?.traceId).toBe(TRACE_ID);
    expect(completed?.spanId).toBe(span?.spanContext().spanId);
  });
});
