import { safeErrorFields } from '../../shared/error-fields.ts';
import { drainLogs } from './logger.ts';

export const ESCAPED_ERROR_MESSAGE = 'unhandled error, exiting';
export const ESCAPED_ERROR_EXIT_CODE = 1;

type EscapedErrorOrigin = 'uncaughtException' | 'unhandledRejection';

/** What the handlers need of `process`: a place to listen for the two events. */
export interface EscapedErrorTarget {
  on(event: EscapedErrorOrigin, listener: (error: unknown) => void): unknown;
}

/**
 * Handlers for an error nothing caught: `log` gets the error and its safe fields (the origin plus
 * `safeErrorFields`, never the message), then the line in flight is written and the process ends
 * with a non-zero code, also when `log` throws. It does not run on in an unknown state: the
 * orchestrator restarts it, and what the system guarantees does not depend on the process.
 */
export function installEscapedErrorHandlers(
  target: EscapedErrorTarget,
  log: (error: unknown, fields: Record<string, unknown>) => void,
  exit: (code: number) => void,
): void {
  let ending = false;
  const handle = (origin: EscapedErrorOrigin, error: unknown): void => {
    if (ending) {
      return;
    }
    ending = true;
    try {
      log(error, { origin, ...safeErrorFields(error) });
    } catch {
      // Nothing more can be written; the exit below is what matters.
    }
    // The exit event of the process flushes what is still queued; this waits for the write in flight.
    void drainLogs().then(() => exit(ESCAPED_ERROR_EXIT_CODE));
  };
  target.on('uncaughtException', (error) => handle('uncaughtException', error));
  target.on('unhandledRejection', (reason) => handle('unhandledRejection', reason));
}
