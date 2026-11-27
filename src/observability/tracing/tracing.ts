import type { AppConfig } from '../../config/env.schema.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';

/** What the SDK module hands back: flushes the buffered spans and stops exporting. */
export interface TracingHandle {
  shutdown(): Promise<void>;
}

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

/** Flushes what is still buffered (bounded by the export timeout) and unregisters; never throws. */
export async function stopTracing(): Promise<void> {
  const handle = current;
  current = undefined;
  await handle?.shutdown().catch(() => undefined);
}
