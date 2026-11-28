import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import { hostname } from 'node:os';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import pino from 'pino';
import type { AppConfig } from '../../config/env.schema.ts';
import { registerTracing } from '../tracing/tracing-sdk.ts';
import { type AppLogger, createLogger, drainLogs, flushLogs } from './logger.ts';
import { runWithCorrelationId } from './request-context.ts';

const ON: AppConfig['tracing'] = { enabled: true, otlpEndpoint: 'http://127.0.0.1:4318' };

function capture(tracing?: AppConfig['tracing']) {
  const lines: Record<string, unknown>[] = [];
  const logger = createLogger(
    {
      logLevel: 'info',
      serviceName: 'test-service',
      ...(tracing === undefined ? {} : { tracing }),
    },
    { write: (chunk: string) => void lines.push(JSON.parse(chunk)) },
  );
  return { lines, logger };
}

type WriteCallback = (error: NodeJS.ErrnoException | null, written: number) => void;

/**
 * Holds every asynchronous write to fd 1 until release(), as a runtime slow to perform it would;
 * other descriptors are written as usual.
 */
function holdStdoutWrites() {
  const original = fs.write as (...args: unknown[]) => void;
  const held: { data: string; finish: () => void }[] = [];
  const spy = spyOn(fs, 'write').mockImplementation(((
    fd: number,
    data: string | NodeJS.ArrayBufferView,
    ...rest: unknown[]
  ) => {
    if (fd !== 1) {
      original(fd, data, ...rest);
      return;
    }
    const callback = rest.at(-1) as WriteCallback;
    held.push({ data: String(data), finish: () => callback(null, Buffer.byteLength(data)) });
  }) as typeof fs.write);
  return {
    messages: () => held.map((write) => JSON.parse(write.data).msg),
    release: () => {
      for (const write of held.splice(0)) {
        write.finish();
      }
    },
    restore: () => spy.mockRestore(),
  };
}

/** Runs `fn` inside an active span and returns that span's ids. */
function insideSpan(fn: () => void): { traceId: string; spanId: string } {
  return trace.getTracer('test').startActiveSpan('work', (span) => {
    fn();
    span.end();
    return span.spanContext();
  });
}

describe('createLogger', () => {
  let handle: ReturnType<typeof registerTracing> | undefined;

  beforeEach(() => {
    handle = registerTracing({
      serviceName: 'test',
      exporter: new InMemorySpanExporter(),
      batch: false,
    });
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  it('says in every line which instance wrote it: the service, the hostname and the pid', () => {
    for (const tracing of [undefined, ON]) {
      const { lines, logger } = capture(tracing);

      logger.info('first');
      logger.warn({ step: 2 }, 'second');

      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toMatchObject({
          service: 'test-service',
          hostname: hostname(),
          pid: process.pid,
        });
      }
    }
  });

  it('adds the trace and span ids of the active span when tracing is on', () => {
    const { lines, logger } = capture(ON);

    const ids = insideSpan(() =>
      runWithCorrelationId('corr-1', () => logger.info({ step: 1 }, 'inside')),
    );

    expect(lines).toEqual([
      {
        level: 'info',
        time: expect.any(String),
        service: 'test-service',
        hostname: expect.any(String),
        pid: expect.any(Number),
        correlationId: 'corr-1',
        traceId: ids.traceId,
        spanId: ids.spanId,
        step: 1,
        msg: 'inside',
      },
    ]);
  });

  it('adds no trace fields outside a span when tracing is on', () => {
    const { lines, logger } = capture(ON);

    logger.info({}, 'outside');

    expect(lines[0]).not.toHaveProperty('traceId');
    expect(lines[0]).not.toHaveProperty('spanId');
  });

  it('writes the lines of today when tracing is off, even inside a span', () => {
    for (const tracing of [{ enabled: false } as const, undefined]) {
      const { lines, logger } = capture(tracing);

      insideSpan(() => runWithCorrelationId('corr-1', () => logger.info({ step: 1 }, 'inside')));

      expect(lines).toEqual([
        {
          level: 'info',
          time: expect.any(String),
          service: 'test-service',
          hostname: expect.any(String),
          pid: expect.any(Number),
          correlationId: 'corr-1',
          step: 1,
          msg: 'inside',
        },
      ]);
    }
  });

  it('writes to one asynchronous stdout destination without a destination, which flushLogs flushes synchronously', () => {
    const streamOf = (logger: AppLogger) =>
      (logger as unknown as Record<symbol, unknown>)[pino.symbols.streamSym] as {
        fd?: unknown;
        sync?: unknown;
        flushSync(): void;
      };
    const first = streamOf(createLogger({ logLevel: 'silent', serviceName: 'test-service' }));
    const second = streamOf(createLogger({ logLevel: 'silent', serviceName: 'other' }));

    expect(second).toBe(first);
    expect(first.fd).toBe(1);
    expect(first.sync).toBe(false);

    const flushSync = spyOn(first, 'flushSync');
    try {
      flushLogs();
      expect(flushSync).toHaveBeenCalledTimes(1);

      flushSync.mockImplementation(() => {
        throw new Error('SonicBoom destroyed');
      });
      expect(() => flushLogs()).not.toThrow();
    } finally {
      flushSync.mockRestore();
    }
  });
});

describe('drainLogs', () => {
  const logger = createLogger({ logLevel: 'info', serviceName: 'test-service' });

  beforeEach(async () => {
    // Nothing of an earlier test is still in flight.
    await drainLogs();
  });

  it('resolves once the line in flight is written, a line flushLogs does not write again', async () => {
    const writes = holdStdoutWrites();
    const writeSync = spyOn(fs, 'writeSync');
    try {
      logger.info('last line');
      expect(writes.messages()).toEqual(['last line']);

      // What the exit handler does: the line in flight is left to the asynchronous write.
      flushLogs();
      expect(writeSync).not.toHaveBeenCalled();

      let drained = false;
      const drain = drainLogs(60_000).then(() => {
        drained = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(drained).toBe(false);

      writes.release();
      await drain;
      expect(drained).toBe(true);
    } finally {
      writeSync.mockRestore();
      writes.release();
      writes.restore();
    }
  });

  it('gives up after its timeout when the write in flight never ends', async () => {
    const writes = holdStdoutWrites();
    try {
      logger.info('stuck line');
      expect(writes.messages()).toEqual(['stuck line']);

      await drainLogs(20);
    } finally {
      writes.release();
      writes.restore();
    }
  });
});
