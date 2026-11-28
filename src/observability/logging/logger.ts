import { hostname } from 'node:os';
import { isSpanContextValid, trace } from '@opentelemetry/api';
import pino, { type DestinationStream, type Logger } from 'pino';
import type { AppConfig } from '../../config/env.schema.ts';
import { getCorrelationId } from './request-context.ts';

export type AppLogger = Logger;

/** Injection token for the application logger. */
export const LOGGER = Symbol('LOGGER');

function correlationFields(): Record<string, string> {
  const correlationId = getCorrelationId();
  return correlationId ? { correlationId } : {};
}

/** The correlation id, plus the ids of the active span when there is one. */
function tracedFields(): Record<string, string> {
  const fields = correlationFields();
  const spanContext = trace.getActiveSpan()?.spanContext();
  if (spanContext === undefined || !isSpanContextValid(spanContext)) {
    return fields;
  }
  return { ...fields, traceId: spanContext.traceId, spanId: spanContext.spanId };
}

let stdout: ReturnType<typeof pino.destination> | undefined;

/**
 * The stdout destination shared by every logger made without one: asynchronous, so a log line
 * never blocks the event loop; flushLogs() writes out what it still holds.
 */
function stdoutDestination(): ReturnType<typeof pino.destination> {
  stdout ??= pino.destination({ fd: 1, sync: false });
  return stdout;
}

/**
 * Writes the lines the stdout destination still has queued, synchronously: for the moment right
 * before the process exits. A write already in flight is not repeated, and it is lost if the
 * process exits before the runtime performs it; drainLogs() waits for it. Never throws.
 */
export function flushLogs(): void {
  try {
    stdout?.flushSync();
  } catch {
    // Nothing more can be written (stdout closed).
  }
}

/** Past this, drainLogs() gives up: a stuck stdout must not hold the exit. */
export const DRAIN_LOGS_TIMEOUT_MS = 1_000;

/**
 * Resolves once the stdout destination has written every line given to it so far, the one in
 * flight included, or after `timeoutMs`. Never rejects.
 */
export function drainLogs(timeoutMs = DRAIN_LOGS_TIMEOUT_MS): Promise<void> {
  const destination = stdout;
  if (destination === undefined) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      destination.off('drain', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    destination.once('drain', done);
    try {
      // Queued behind whatever is in flight, an empty write ends in 'drain' once all is written.
      destination.write('');
    } catch {
      done();
    }
  });
}

/** Tracing is optional, so callers that pass only the level and the service name log without it. */
export function createLogger(
  config: Pick<AppConfig, 'logLevel' | 'serviceName'> & Partial<Pick<AppConfig, 'tracing'>>,
  destination?: DestinationStream,
): AppLogger {
  return pino(
    {
      level: config.logLevel,
      // hostname is the container id in a container, so a line says which instance wrote it.
      base: { service: config.serviceName, hostname: hostname(), pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        // Emit the level as a label ("info") instead of pino's numeric default (30).
        level: (label) => ({ level: label }),
      },
      mixin: config.tracing?.enabled === true ? tracedFields : correlationFields,
    },
    destination ?? stdoutDestination(),
  );
}
