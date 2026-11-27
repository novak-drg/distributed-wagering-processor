import type { AppConfig } from '../../config/env.schema.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';

/** What the SDK module hands back: flushes the buffered spans and stops exporting. */
export interface TracingHandle {
  shutdown(): Promise<void>;
}

/**
 * The longest the stop waits for the last export. The exporter's own timeout does not cover a
 * connection that never opens (a collector that drops packets), which stays pending for ~20 s.
 */
export const STOP_TRACING_TIMEOUT_MS = 2_000;

let current: TracingHandle | undefined;

/**
 * Starts tracing when the config has an OTLP endpoint; otherwise does nothing and loads nothing:
 * the SDK is imported here, on demand, so without tracing no SDK code runs and no connection opens.
 * Returns whether tracing is on.
 */
export async function startTracing(
  config: Pick<AppConfig, 'serviceName' | 'tracing'>,
  logger?: ApplicationLogger,
): Promise<boolean> {
  if (!config.tracing.enabled) {
    return false;
  }
  if (current === undefined) {
    const sdk = await import('./tracing-sdk.ts');
    current = sdk.registerTracing({
      serviceName: config.serviceName,
      exporter: sdk.otlpExporter(config.tracing.otlpEndpoint),
      batch: true,
    });
    // The origin only: credentials or a token in the URL never reach a log line.
    logger?.info({ otlpEndpoint: new URL(config.tracing.otlpEndpoint).origin }, 'tracing started');
  }
  return true;
}

/**
 * Flushes what is still buffered and unregisters, waiting at most STOP_TRACING_TIMEOUT_MS; never
 * throws. A no-op when tracing never started.
 */
export async function stopTracing(logger?: Pick<ApplicationLogger, 'warn'>): Promise<void> {
  const handle = current;
  current = undefined;
  if (handle !== undefined) {
    await shutdownWithin(handle, STOP_TRACING_TIMEOUT_MS, logger);
  }
}

/**
 * The handle's shutdown, given up after `timeoutMs` with a warning: the export may still be pending
 * then, so the caller is expected to exit. Never throws; the timer is cleared either way.
 */
export async function shutdownWithin(
  handle: TracingHandle,
  timeoutMs: number,
  logger?: Pick<ApplicationLogger, 'warn'>,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<true>((resolve) => {
    timer = setTimeout(() => resolve(true), timeoutMs);
  });
  const finished = handle.shutdown().then(
    () => false as const,
    () => false as const,
  );
  try {
    if (await Promise.race([finished, timedOut])) {
      logger?.warn({ reason: 'timeout' }, 'tracing stop timed out');
    }
  } finally {
    clearTimeout(timer);
  }
}
