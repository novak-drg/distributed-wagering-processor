import { safeErrorFields } from '../../shared/error-fields.ts';

export const ESCAPED_ERROR_MESSAGE = 'unhandled error, exiting';
export const ESCAPED_ERROR_EXIT_CODE = 1;

export type EscapedErrorOrigin = 'uncaughtException' | 'unhandledRejection';

export interface EscapedErrorLogger {
  fatal(fields: Record<string, unknown>, message: string): void;
}

/** What the handlers need of `process`: a place to listen for the two events. */
export interface EscapedErrorTarget {
  on(event: EscapedErrorOrigin, listener: (error: unknown) => void): unknown;
}

export interface EscapedErrorDeps {
  /** The application logger, once it exists. */
  readonly logger: () => EscapedErrorLogger | undefined;
  /** Writes the line when there is no logger yet (the configuration is not valid until then). */
  readonly fallback: (error: unknown) => void;
  /** Writes out the log lines still queued, synchronously. */
  readonly flush: () => void;
  /** Resolves once the line in flight is written, which a synchronous flush does not write. */
  readonly drain: () => Promise<void>;
  readonly exit: (code: number) => void;
}

/** What may be logged about an error nobody handled: where it came from, then the safe fields. */
export function escapedErrorFields(
  origin: EscapedErrorOrigin,
  error: unknown,
): Record<string, unknown> {
  return { origin, ...safeErrorFields(error) };
}

/**
 * Handlers that log an error nothing caught, by its safe fields only, write the logs out and end
 * the process with a non-zero code: it does not run on in an unknown state. The orchestrator
 * restarts it, and what the system guarantees does not depend on the process.
 */
export function installEscapedErrorHandlers(
  target: EscapedErrorTarget,
  deps: EscapedErrorDeps,
): void {
  let ending = false;
  const handle = (origin: EscapedErrorOrigin, error: unknown): void => {
    if (ending) {
      return;
    }
    ending = true;
    let written: Promise<void> = Promise.resolve();
    try {
      const logger = deps.logger();
      if (logger === undefined) {
        deps.fallback(error);
      } else {
        logger.fatal(escapedErrorFields(origin, error), ESCAPED_ERROR_MESSAGE);
      }
      deps.flush();
      written = deps.drain();
    } catch {
      // Nothing more can be written; the exit below is what matters.
    }
    void written.catch(() => undefined).then(() => deps.exit(ESCAPED_ERROR_EXIT_CODE));
  };
  target.on('uncaughtException', (error) => handle('uncaughtException', error));
  target.on('unhandledRejection', (reason) => handle('unhandledRejection', reason));
}
