import pino, { type DestinationStream, type Logger } from 'pino';
import type { AppConfig } from '../../config/env.schema.ts';
import { getCorrelationId } from './request-context.ts';

export type AppLogger = Logger;

/** Injection token for the application logger. */
export const LOGGER = Symbol('LOGGER');

export function createLogger(
  config: Pick<AppConfig, 'logLevel' | 'serviceName'>,
  destination?: DestinationStream,
): AppLogger {
  return pino(
    {
      level: config.logLevel,
      base: { service: config.serviceName },
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: {
        // Emit the level as a label ("info") instead of pino's numeric default (30).
        level: (label) => ({ level: label }),
      },
      mixin: () => {
        const correlationId = getCorrelationId();
        return correlationId ? { correlationId } : {};
      },
    },
    destination,
  );
}
