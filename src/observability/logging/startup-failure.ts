import pino, { type DestinationStream } from 'pino';
import { ConfigError } from '../../config/env.schema.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';

export const STARTUP_FAILURE_MESSAGE = 'application failed to start';

/**
 * Fields of the startup failure line. An invalid configuration gives its problems, each a variable
 * name and a reason, never a value. Any other error gives its name and, when it is a short token,
 * its code. Never the message, which may carry connection details, nor the stack.
 */
export function startupFailureFields(error: unknown): Record<string, unknown> {
  if (error instanceof ConfigError) {
    return { errorName: error.name, problems: [...error.problems] };
  }
  const { stack: _stack, ...fields } = safeErrorFields(error);
  return fields;
}

/**
 * Writes the one fatal line of a failed start, synchronously to stderr by default so it is out
 * before the process exits. A logger of its own: without a valid configuration there is no
 * service name, so the line carries none in any case.
 */
export function logStartupFailure(
  error: unknown,
  destination: DestinationStream = pino.destination({ fd: 2, sync: true }),
): void {
  const logger = pino(
    {
      base: null,
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
    },
    destination,
  );
  logger.fatal(startupFailureFields(error), STARTUP_FAILURE_MESSAGE);
}
