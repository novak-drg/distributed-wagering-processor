import type { LoggerService } from '@nestjs/common';
import { safeErrorFields } from '../../shared/error-fields.ts';
import type { AppLogger } from './logger.ts';

// Framework bootstrap chatter (one line per module/route) is useful only when debugging.
const BOOTSTRAP_CONTEXTS = new Set(['InstanceLoader', 'RoutesResolver', 'RouterExplorer']);

/** The message of every line written for an error the framework reports. */
export const FRAMEWORK_ERROR_MESSAGE = 'framework reported an error';

/** A logging context as Nest names one: a class name, never a sentence or a stack. */
const CONTEXT = /^[\w$.:-]{1,100}$/;

/** What a thrown value turns into when Nest passes it as text: a stack, or `Name: message`. */
const ERROR_TEXT = /^\w*(?:Error|Exception)\b|\n {4}at /;

type Level = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

/** Nest passes the logging context (class name) as the last string argument. */
function splitContext(params: unknown[]): { context?: string; rest: unknown[] } {
  const last = params[params.length - 1];
  if (typeof last === 'string' && CONTEXT.test(last)) {
    return { context: last, rest: params.slice(0, -1) };
  }
  return { rest: params };
}

/** An Error, anything that carries a stack or a message, or the text of one. */
function isErrorLike(value: unknown): boolean {
  if (typeof value === 'string') {
    return ERROR_TEXT.test(value);
  }
  return typeof value === 'object' && value !== null && ('stack' in value || 'message' in value);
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
    const fields: Record<string, unknown> = context === undefined ? {} : { context };
    // An error's message and stack may repeat input values or connection details: only what
    // safeErrorFields keeps goes out, under a message of our own, and Nest's text is dropped.
    const error = [message, ...rest].find(isErrorLike);
    if (error !== undefined) {
      this.logger[effectiveLevel](
        { ...fields, ...safeErrorFields(error) },
        FRAMEWORK_ERROR_MESSAGE,
      );
      return;
    }
    if (typeof message === 'object' && message !== null) {
      this.logger[effectiveLevel]({ ...fields, ...message });
      return;
    }
    this.logger[effectiveLevel](fields, String(message));
  }
}
