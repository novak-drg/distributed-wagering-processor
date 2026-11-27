import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import {
  HttpLoggingMiddleware,
  type HttpRequest,
  requestLogLevel,
  resolveCorrelationId,
} from './http-logging.middleware.ts';
import { createLogger } from './logger.ts';
import { getCorrelationId } from './request-context.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function setup() {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger(
    { logLevel: 'debug', serviceName: 'test-service' },
    { write: (chunk: string) => void lines.push(JSON.parse(chunk)) },
  );
  return { lines, middleware: new HttpLoggingMiddleware(logger) };
}

function fakeResponse() {
  const headers = new Map<string, string>();
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    setHeader: (name: string, value: string) => void headers.set(name, value),
  });
  return { res: res as unknown as ServerResponse & EventEmitter, headers };
}

function fakeRequest(path: string, headers: Record<string, string> = {}): HttpRequest {
  return { method: 'GET', url: path, originalUrl: path, headers } as unknown as HttpRequest;
}

describe('resolveCorrelationId', () => {
  it('honours a valid incoming id', () => {
    expect(resolveCorrelationId('abc-123')).toBe('abc-123');
  });

  it('generates a UUID when absent', () => {
    expect(resolveCorrelationId(undefined)).toMatch(UUID);
  });

  it('replaces unusable values instead of echoing them', () => {
    expect(resolveCorrelationId('has spaces')).toMatch(UUID);
    expect(resolveCorrelationId('x'.repeat(129))).toMatch(UUID);
    expect(resolveCorrelationId(['a', 'b'])).toMatch(UUID);
  });
});

describe('HttpLoggingMiddleware', () => {
  it('echoes the incoming correlation id and logs it on the request line', () => {
    const { lines, middleware } = setup();
    const { res, headers } = fakeResponse();
    let seenInHandler: string | undefined;

    middleware.use(
      fakeRequest('/wagers?token=secret', { 'x-correlation-id': 'abc-123' }),
      res,
      () => {
        seenInHandler = getCorrelationId();
      },
    );
    res.statusCode = 201;
    res.emit('finish');

    expect(headers.get('x-correlation-id')).toBe('abc-123');
    expect(seenInHandler).toBe('abc-123');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 'info',
      service: 'test-service',
      correlationId: 'abc-123',
      method: 'GET',
      path: '/wagers',
      statusCode: 201,
    });
    expect(typeof lines[0]?.durationMs).toBe('number');
    expect(new Date(String(lines[0]?.time)).toISOString()).toBe(lines[0]?.time as string);
    expect(JSON.stringify(lines[0])).not.toContain('secret');
  });

  it('generates a correlation id when the header is absent', () => {
    const { lines, middleware } = setup();
    const { res, headers } = fakeResponse();

    middleware.use(fakeRequest('/wagers'), res, () => {});
    res.emit('finish');

    const generated = headers.get('x-correlation-id');
    expect(generated).toMatch(UUID);
    expect(lines[0]?.correlationId).toBe(generated);
  });

  it('logs health endpoints at debug', () => {
    const { lines, middleware } = setup();
    const { res } = fakeResponse();

    middleware.use(fakeRequest('/health/ready'), res, () => {});
    res.emit('finish');

    expect(lines[0]?.level).toBe('debug');
  });

  it('logs the metrics scrape at debug, by its path without the query string', () => {
    const { lines, middleware } = setup();
    const { res } = fakeResponse();

    middleware.use(fakeRequest('/metrics?name=x'), res, () => {});
    res.emit('finish');

    expect(lines).toEqual([
      expect.objectContaining({
        level: 'debug',
        msg: 'request completed',
        path: '/metrics',
        statusCode: 200,
      }),
    ]);
  });

  it('logs the metrics scrape with a trailing slash at debug too', () => {
    const { lines, middleware } = setup();
    const { res } = fakeResponse();

    middleware.use(fakeRequest('/metrics/?name=x'), res, () => {});
    res.emit('finish');

    expect(lines).toEqual([
      expect.objectContaining({ level: 'debug', path: '/metrics/', statusCode: 200 }),
    ]);
  });
});

describe('requestLogLevel', () => {
  it.each([
    ['/health/ready', 'debug'],
    ['/health/live', 'debug'],
    ['/health', 'debug'],
    ['/metrics', 'debug'],
    ['/metrics/', 'debug'],
    ['/metrics?name=x', 'debug'],
    ['/metrics/?name=x', 'debug'],
    ['/metrics/x', 'info'],
    ['/metrics//', 'info'],
    ['/metricsx', 'info'],
    ['/wallets', 'info'],
    ['/', 'info'],
    ['', 'info'],
  ] as const)('logs %p at %s', (path, level) => {
    expect(requestLogLevel(path)).toBe(level);
  });
});
