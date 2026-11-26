import type { LoggerService } from '@nestjs/common';
import type { AppLogger } from './logger.ts';

// Framework bootstrap chatter (one line per module/route) is useful only when debugging.
const BOOTSTRAP_CONTEXTS = new Set(['InstanceLoader', 'RoutesResolver', 'RouterExplorer']);

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** Nest passes the logging context (class name) as the last string argument. */
function splitContext(params: unknown[]): { context?: string; rest: unknown[] } {
  const last = params[params.length - 1];
  if (typeof last === 'string') {
    return { context: last, rest: params.slice(0, -1) };
  }
  return { rest: params };
}

export class NestLogger implements LoggerService {
  constructor(private readonly logger: AppLogger) {}

  log(message: unknown, ...params: unknown[]): void {
    this.write('info', message, params);
  }

  error(message: unknown, ...params: unknown[]): void {
    this.write('error', message, params);
  }

  warn(message: unknown, ...params: unknown[]): void {
    this.write('warn', message, params);
  }

  debug(message: unknown, ...params: unknown[]): void {
    this.write('debug', message, params);
  }

  verbose(message: unknown, ...params: unknown[]): void {
    this.write('trace', message, params);
  }

  fatal(message: unknown, ...params: unknown[]): void {
    this.write('fatal', message, params);
  }

  private write(level: Level, message: unknown, params: unknown[]): void {
    const { context, rest } = splitContext(params);
    const effectiveLevel =
      level === 'info' && context && BOOTSTRAP_CONTEXTS.has(context) ? 'debug' : level;
    const fields: Record<string, unknown> = {};
    if (context) {
      fields.context = context;
    }
    if (level === 'error' && typeof rest[0] === 'string') {
      fields.stack = rest[0];
    }
    if (message instanceof Error) {
      fields.err = message;
      this.logger[effectiveLevel](fields, message.message);
      return;
    }
    if (typeof message === 'object' && message !== null) {
      this.logger[effectiveLevel]({ ...fields, ...message });
      return;
    }
    this.logger[effectiveLevel](fields, String(message));
  }
}
