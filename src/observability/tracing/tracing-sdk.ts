import { hostname } from 'node:os';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  SimpleSpanProcessor,
  type SpanExporter,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import type { TracingHandle } from './tracing.ts';

/**
 * Bound of one export, as the exporter applies it. In Bun it does not cover a connection that never
 * opens, so the stop has a bound of its own (STOP_TRACING_TIMEOUT_MS in tracing.ts).
 */
export const EXPORT_TIMEOUT_MS = 2_000;

export function otlpExporter(endpoint: string): SpanExporter {
  return new OTLPTraceExporter({ url: `${endpoint}/v1/traces`, timeoutMillis: EXPORT_TIMEOUT_MS });
}

export interface RegisterTracingOptions {
  readonly serviceName: string;
  readonly exporter: SpanExporter;
  /** Batch in the application; one export per span in tests that read an in-memory exporter. */
  readonly batch: boolean;
}

/**
 * Registers the process-wide context manager, W3C propagator and tracer provider. Throws when
 * another registration is already in place, which would otherwise be ignored without a word.
 */
export function registerTracing(options: RegisterTracingOptions): TracingHandle {
  const processor = options.batch
    ? new BatchSpanProcessor({
        exporter: options.exporter,
        scheduledDelayMillis: 1_000,
        exportTimeoutMillis: EXPORT_TIMEOUT_MS,
      })
    : new SimpleSpanProcessor({ exporter: options.exporter });
  const provider = new TracerProvider({
    resource: resourceFromAttributes({
      'service.name': options.serviceName,
      'service.instance.id': hostname(),
    }),
    // Everything is recorded, unless the caller's traceparent says it is not sampled.
    sampler: new ParentBasedSampler({ root: new AlwaysOnSampler() }),
    spanProcessors: [processor],
  });
  const registered = [
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable()),
    propagation.setGlobalPropagator(new W3CTraceContextPropagator()),
    trace.setGlobalTracerProvider(provider),
  ];
  if (registered.includes(false)) {
    throw new Error('tracing is already registered in this process');
  }
  return {
    async shutdown() {
      try {
        await provider.shutdown();
      } finally {
        trace.disable();
        propagation.disable();
        context.disable();
      }
    },
  };
}
