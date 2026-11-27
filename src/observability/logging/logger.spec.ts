import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import type { AppConfig } from '../../config/env.schema.ts';
import { registerTracing } from '../tracing/tracing-sdk.ts';
import { createLogger } from './logger.ts';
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
          correlationId: 'corr-1',
          step: 1,
          msg: 'inside',
        },
      ]);
    }
  });
});
