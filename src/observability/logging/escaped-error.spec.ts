import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  ESCAPED_ERROR_EXIT_CODE,
  ESCAPED_ERROR_MESSAGE,
  type EscapedErrorDeps,
  installEscapedErrorHandlers,
} from './escaped-error.ts';

const SECRET = 'marker-insert into wallets values (player-42, 100.00)';

interface Fixture {
  readonly target: EventEmitter;
  readonly calls: string[];
  readonly lines: { fields: Record<string, unknown>; message: string }[];
  readonly fallbackErrors: unknown[];
  readonly exits: number[];
  /** Resolves at the first exit. */
  readonly exited: Promise<void>;
}

function install(options: { withLogger?: boolean; failLogging?: boolean } = {}): Fixture {
  const { withLogger = true, failLogging = false } = options;
  const target = new EventEmitter();
  const calls: string[] = [];
  const lines: Fixture['lines'] = [];
  const fallbackErrors: unknown[] = [];
  const exits: number[] = [];
  let resolveExited: () => void = () => {};
  const exited = new Promise<void>((resolve) => {
    resolveExited = resolve;
  });
  const deps: EscapedErrorDeps = {
    logger: () =>
      withLogger
        ? {
            fatal: (fields, message) => {
              calls.push('log');
              if (failLogging) {
                throw new Error('stdout closed');
              }
              lines.push({ fields, message });
            },
          }
        : undefined,
    fallback: (error) => {
      calls.push('fallback');
      fallbackErrors.push(error);
    },
    flush: () => void calls.push('flush'),
    drain: async () => {
      calls.push('drain');
    },
    exit: (code) => {
      calls.push('exit');
      exits.push(code);
      resolveExited();
    },
  };
  installEscapedErrorHandlers(target, deps);
  return { target, calls, lines, fallbackErrors, exits, exited };
}

describe('installEscapedErrorHandlers', () => {
  it('logs an uncaught exception by its safe fields, flushes, then exits non-zero', async () => {
    const fixture = install();
    const error = Object.assign(new Error(SECRET), { code: 'ECONNRESET', detail: SECRET });

    fixture.target.emit('uncaughtException', error);
    await fixture.exited;

    expect(fixture.calls).toEqual(['log', 'flush', 'drain', 'exit']);
    expect(fixture.exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
    expect(ESCAPED_ERROR_EXIT_CODE).not.toBe(0);
    expect(fixture.lines).toHaveLength(1);
    expect(fixture.lines[0]?.message).toBe(ESCAPED_ERROR_MESSAGE);
    expect(fixture.lines[0]?.fields).toMatchObject({
      origin: 'uncaughtException',
      errorName: 'Error',
      code: 'ECONNRESET',
    });
    expect(Object.keys(fixture.lines[0]?.fields ?? {})).not.toContain('message');
    expect(JSON.stringify(fixture.lines)).not.toContain(SECRET);
  });

  it('logs an unhandled rejection the same way, naming a non-error by its type', async () => {
    const fixture = install();

    fixture.target.emit('unhandledRejection', SECRET);
    await fixture.exited;

    expect(fixture.calls).toEqual(['log', 'flush', 'drain', 'exit']);
    expect(fixture.lines[0]?.fields).toEqual({
      origin: 'unhandledRejection',
      errorName: 'string',
    });
    expect(JSON.stringify(fixture.lines)).not.toContain(SECRET);
  });

  it('hands the error to the fallback while there is no logger, and still exits', async () => {
    const fixture = install({ withLogger: false });
    const error = new Error(SECRET);

    fixture.target.emit('unhandledRejection', error);
    await fixture.exited;

    expect(fixture.calls).toEqual(['fallback', 'flush', 'drain', 'exit']);
    expect(fixture.fallbackErrors).toEqual([error]);
    expect(fixture.exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });

  it('exits even when writing the line fails', async () => {
    const fixture = install({ failLogging: true });

    fixture.target.emit('uncaughtException', new Error(SECRET));
    await fixture.exited;

    expect(fixture.exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });

  it('writes one line and exits once when a second error arrives while the process ends', async () => {
    const fixture = install();

    fixture.target.emit('uncaughtException', new Error('first'));
    fixture.target.emit('unhandledRejection', new Error('second'));
    await fixture.exited;

    expect(fixture.lines).toHaveLength(1);
    expect(fixture.exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });
});
