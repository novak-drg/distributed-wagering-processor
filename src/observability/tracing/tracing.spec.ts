import { afterEach, describe, expect, it, jest } from 'bun:test';
import {
  context,
  type ProxyTracerProvider,
  propagation,
  ROOT_CONTEXT,
  trace,
} from '@opentelemetry/api';
import { InMemorySpanExporter, TracerProvider } from '@opentelemetry/sdk-trace';
import type { LogFields } from '../../shared/application-logger.ts';
import { STOP_TRACING_TIMEOUT_MS, shutdownWithin, startTracing, stopTracing } from './tracing.ts';
import { registerTracing } from './tracing-sdk.ts';

/** The span inside a startActiveSpan, as the instrumented code would see it. */
function activeSpanInside(): unknown {
  return trace.getTracer('test').startActiveSpan('probe', (span) => {
    span.end();
    return trace.getActiveSpan();
  });
}

/** Whether an SDK provider is registered, checked without making a span that would be exported. */
function providerRegistered(): boolean {
  return (trace.getTracerProvider() as ProxyTracerProvider).getDelegate() instanceof TracerProvider;
}

function recordingLogger() {
  const lines: { fields: LogFields; message: string }[] = [];
  const record = (fields: LogFields, message: string) => void lines.push({ fields, message });
  return { lines, logger: { debug: record, info: record, warn: record, error: record } };
}

describe('startTracing', () => {
  afterEach(async () => {
    await stopTracing();
  });

  it('does nothing with tracing off: false, and no provider registered', async () => {
    const { lines, logger } = recordingLogger();

    await expect(
      startTracing({ serviceName: 'test', tracing: { enabled: false } }, logger),
    ).resolves.toBe(false);

    expect(providerRegistered()).toBe(false);
    expect(activeSpanInside()).toBeUndefined();
    expect(lines).toEqual([]);
  });

  it('registers once with tracing on, logs the collector origin only, and stops', async () => {
    const { lines, logger } = recordingLogger();
    // No span is made in this test, so nothing is ever sent to this port.
    const config = {
      serviceName: 'test',
      tracing: { enabled: true, otlpEndpoint: 'http://user:token@127.0.0.1:9/otlp' },
    } as const;

    await expect(startTracing(config, logger)).resolves.toBe(true);
    await expect(startTracing(config, logger)).resolves.toBe(true);

    expect(providerRegistered()).toBe(true);
    expect(lines).toEqual([
      { fields: { otlpEndpoint: 'http://127.0.0.1:9' }, message: 'tracing started' },
    ]);

    await stopTracing();
    expect(providerRegistered()).toBe(false);
    expect(activeSpanInside()).toBeUndefined();
  });

  it('stops without throwing when tracing never started', async () => {
    await expect(stopTracing()).resolves.toBeUndefined();
  });
});

describe('shutdownWithin', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  /** Lets the promise callbacks queued by a timer run. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) {
      await Promise.resolve();
    }
  }

  it('gives up on a shutdown that never settles at the deadline, with a warning', async () => {
    jest.useFakeTimers();
    const { lines, logger } = recordingLogger();
    let returned = false;

    const stopping = shutdownWithin(
      { shutdown: () => new Promise<void>(() => undefined) },
      STOP_TRACING_TIMEOUT_MS,
      logger,
    ).then(() => {
      returned = true;
    });
    jest.advanceTimersByTime(STOP_TRACING_TIMEOUT_MS - 1);
    await settle();
    expect(returned).toBe(false);
    expect(lines).toEqual([]);

    jest.advanceTimersByTime(1);
    await stopping;

    expect(STOP_TRACING_TIMEOUT_MS).toBe(2_000);
    expect(lines).toEqual([{ fields: { reason: 'timeout' }, message: 'tracing stop timed out' }]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('returns as soon as the shutdown settles, without a warning and without a timer left', async () => {
    jest.useFakeTimers();
    const { lines, logger } = recordingLogger();

    for (const shutdown of [
      () => Promise.resolve(),
      () => Promise.reject(new Error('export failed: player-secret')),
    ]) {
      await shutdownWithin({ shutdown }, STOP_TRACING_TIMEOUT_MS, logger);
      expect(jest.getTimerCount()).toBe(0);
    }

    expect(lines).toEqual([]);
  });
});

describe('registerTracing', () => {
  let handle: ReturnType<typeof registerTracing> | undefined;

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  it('throws when tracing is already registered', () => {
    handle = registerTracing({
      serviceName: 'test',
      exporter: new InMemorySpanExporter(),
      batch: false,
    });

    expect(() =>
      registerTracing({ serviceName: 'test', exporter: new InMemorySpanExporter(), batch: false }),
    ).toThrow('tracing is already registered in this process');
  });

  it('records spans with the service resource until shutdown unregisters everything', async () => {
    const exporter = new InMemorySpanExporter();
    handle = registerTracing({ serviceName: 'wagering-test', exporter, batch: false });

    activeSpanInside();
    const [span] = exporter.getFinishedSpans();
    expect(span?.resource.attributes['service.name']).toBe('wagering-test');
    expect(typeof span?.resource.attributes['service.instance.id']).toBe('string');

    await handle.shutdown();
    handle = undefined;

    expect(activeSpanInside()).toBeUndefined();
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    expect(carrier).toEqual({});
    expect(context.active()).toBe(ROOT_CONTEXT);

    const again = registerTracing({ serviceName: 'test', exporter, batch: false });
    expect(activeSpanInside()).toBeDefined();
    await again.shutdown();
  });

  it('follows the sampling decision of the caller', () => {
    const exporter = new InMemorySpanExporter();
    handle = registerTracing({ serviceName: 'test', exporter, batch: false });
    const notSampled = propagation.extract(ROOT_CONTEXT, {
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-00',
    });

    trace.getTracer('test').startActiveSpan('probe', {}, notSampled, (span) => span.end());

    expect(exporter.getFinishedSpans()).toEqual([]);
  });
});
