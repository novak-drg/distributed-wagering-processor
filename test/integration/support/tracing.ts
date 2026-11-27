import { randomBytes } from 'node:crypto';
import type { ExportResult } from '@opentelemetry/core';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import { registerTracing } from '../../../src/observability/tracing/tracing-sdk.ts';
import { integrationConfig } from './env.ts';
import { findLeaks, type Leak, recordLogLine, type SensitiveValues } from './log-hygiene.ts';
import { pollUntil } from './poll.ts';

// Tracing in the test process: the real provider, context manager and propagator of the
// application, with an in-memory exporter in place of OTLP, and readers of the spans it kept.

/**
 * Turns tracing on in the configuration, so the application installs its HTTP middleware, its
 * statement hook and its SQS middleware. Nothing is ever sent there: only main.ts creates the OTLP
 * exporter, and the tests never run it in this process.
 */
export const TRACING_ENV: Readonly<Record<string, string>> = {
  OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:9',
};

/** integrationConfig with tracing on. */
export function tracedConfig(overrides: Record<string, string> = {}): AppConfig {
  return integrationConfig({ ...overrides, ...TRACING_ENV });
}

/** A span as one JSON line: everything a backend would store, but the timings. */
export function spanLine(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    kind: span.kind,
    traceId: traceIdOf(span),
    spanId: spanIdOf(span),
    parentSpanId: parentSpanIdOf(span),
    status: span.status,
    attributes: span.attributes,
    events: span.events.map((event) => ({ name: event.name, attributes: event.attributes })),
    links: span.links.map((link) => ({
      traceId: link.context.traceId,
      spanId: link.context.spanId,
      attributes: link.attributes,
    })),
    resource: span.resource.attributes,
    scope: span.instrumentationScope.name,
  });
}

/** Keeps every exported span, and records each one for the log sweep of the run. */
class SweptSpanExporter extends InMemorySpanExporter {
  override export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    for (const span of spans) {
      recordLogLine('span', spanLine(span));
    }
    super.export(spans, resultCallback);
  }
}

export interface TestTracing {
  /** Every span ended since the install or the last reset, in the order they ended. */
  spans(): readonly ReadableSpan[];
  reset(): void;
  /** Polls until an ended span satisfies `predicate`. */
  waitForSpan(
    description: string,
    predicate: (span: ReadableSpan) => boolean,
    timeoutMs?: number,
  ): Promise<ReadableSpan>;
  /** Unregisters the provider, the context manager and the propagator; the spans are dropped. */
  uninstall(): Promise<void>;
}

/**
 * Registers tracing for this process with one export per ended span. Throws when a registration is
 * already in place, so every file must call uninstall() in afterAll, also when a test failed.
 */
export function installTestTracing(): TestTracing {
  const exporter = new SweptSpanExporter();
  const handle = registerTracing({
    serviceName: 'wagering-processor-integration',
    exporter,
    batch: false,
  });
  return {
    spans: () => [...exporter.getFinishedSpans()],
    reset: () => exporter.reset(),
    waitForSpan: (description, predicate, timeoutMs = 20_000) =>
      pollUntil(description, async () => exporter.getFinishedSpans().find(predicate), {
        timeoutMs,
        intervalMs: 10,
      }),
    uninstall: () => handle.shutdown(),
  };
}

// ---- span ids and the tree ------------------------------------------------------------------

export function traceIdOf(span: ReadableSpan): string {
  return span.spanContext().traceId;
}

export function spanIdOf(span: ReadableSpan): string {
  return span.spanContext().spanId;
}

/** The id of the parent span, local or remote; undefined for a span that started a trace. */
export function parentSpanIdOf(span: ReadableSpan): string | undefined {
  return span.parentSpanContext?.spanId;
}

/** Milliseconds since the epoch. */
export function startMs(span: ReadableSpan): number {
  return span.startTime[0] * 1_000 + span.startTime[1] / 1e6;
}

export function endMs(span: ReadableSpan): number {
  return span.endTime[0] * 1_000 + span.endTime[1] / 1e6;
}

export function durationMs(span: ReadableSpan): number {
  return span.duration[0] * 1_000 + span.duration[1] / 1e6;
}

function byStart(a: ReadableSpan, b: ReadableSpan): number {
  return a.startTime[0] - b.startTime[0] || a.startTime[1] - b.startTime[1];
}

/** The spans of one trace, in the order they started. */
export function spansOfTrace(spans: readonly ReadableSpan[], traceId: string): ReadableSpan[] {
  return spans.filter((span) => traceIdOf(span) === traceId).sort(byStart);
}

/** The direct children of `parent`, in the order they started. */
export function childrenOf(spans: readonly ReadableSpan[], parent: ReadableSpan): ReadableSpan[] {
  return spans
    .filter(
      (span) => traceIdOf(span) === traceIdOf(parent) && parentSpanIdOf(span) === spanIdOf(parent),
    )
    .sort(byStart);
}

export function namesOf(spans: readonly ReadableSpan[]): string[] {
  return spans.map((span) => span.name);
}

/**
 * The spans that start a trace as far as this process saw it: no parent, or a parent that is not
 * among the spans (a caller's traceparent).
 */
export function rootsOf(spans: readonly ReadableSpan[]): ReadableSpan[] {
  const ids = new Set(spans.map((span) => `${traceIdOf(span)}/${spanIdOf(span)}`));
  return spans.filter((span) => {
    const parent = parentSpanIdOf(span);
    return parent === undefined || !ids.has(`${traceIdOf(span)}/${parent}`);
  });
}

export interface Traceparent {
  readonly traceId: string;
  readonly spanId: string;
  /** The W3C header value, sampled. */
  readonly header: string;
}

/** A caller's W3C trace context with random ids, sampled. */
export function newTraceparent(): Traceparent {
  const traceId = randomBytes(16).toString('hex');
  const spanId = randomBytes(8).toString('hex');
  return { traceId, spanId, header: `00-${traceId}-${spanId}-01` };
}

/** The ids of a W3C traceparent value; undefined when it is not one. */
export function parseTraceparent(value: string | undefined): Traceparent | undefined {
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/.exec(value ?? '');
  if (match?.[1] === undefined || match[2] === undefined) {
    return undefined;
  }
  return { traceId: match[1], spanId: match[2], header: match[0] };
}

// ---- what a span must never carry --------------------------------------------------------------

/** Attributes the database instrumentations of others use for the statement text. */
const SQL_TEXT_ATTRIBUTES: ReadonlySet<string> = new Set([
  'db.query.text',
  'db.statement',
  'db.query.parameter',
]);

/** Words of a statement that its operation and table never hold. */
const SQL_CLAUSE = /\b(?:from|into|values|set|where|join|returning|for update)\b|"/i;

function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') {
    return [value];
  }
  if (Array.isArray(value)) {
    return value.flatMap(stringsOf);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.values(value).flatMap(stringsOf);
  }
  return [];
}

/**
 * The leaks of the spans, as findLeaks finds them in log lines (a registered text anywhere, a
 * registered amount as a whole token, a field named like a player, an amount, a balance or a
 * key), plus any statement text: an attribute that holds one, or a clause of SQL in a name or a
 * value.
 */
export function findSpanLeaks(spans: readonly ReadableSpan[], sensitive: SensitiveValues): Leak[] {
  const leaks = findLeaks(
    spans.map((span) => ({ source: 'span', line: spanLine(span) })),
    sensitive,
  );
  for (const span of spans) {
    const keys = Object.keys(span.attributes).filter((key) => SQL_TEXT_ATTRIBUTES.has(key));
    const texts = [span.name, ...stringsOf(span.attributes), ...stringsOf(span.events)];
    if (keys.length > 0 || texts.some((text) => SQL_CLAUSE.test(text))) {
      leaks.push({ source: 'span', reason: 'statement text', line: spanLine(span) });
    }
  }
  return leaks;
}
