import { describe, expect, it } from 'bun:test';
import { EventEmitter } from 'node:events';
import { ESCAPED_ERROR_EXIT_CODE, installEscapedErrorHandlers } from './escaped-error.ts';

const SECRET = 'marker-insert into wallets values (player-42, 100.00)';

/** Handlers installed on a fresh emitter; `exited` resolves with the code of the first exit. */
function install(log?: (error: unknown, fields: Record<string, unknown>) => void) {
  const target = new EventEmitter();
  const lines: Record<string, unknown>[] = [];
  const exits: number[] = [];
  const exited = new Promise<void>((resolve) => {
    installEscapedErrorHandlers(
      target,
      log ?? ((_error, fields) => void lines.push(fields)),
      (code) => {
        exits.push(code);
        resolve();
      },
    );
  });
  return { target, lines, exits, exited };
}

describe('installEscapedErrorHandlers', () => {
  it('logs an uncaught exception by its safe fields, then exits non-zero', async () => {
    const { target, lines, exits, exited } = install();
    const error = Object.assign(new Error(SECRET), { code: 'ECONNRESET', detail: SECRET });

    target.emit('uncaughtException', error);
    await exited;

    expect(lines).toEqual([
      {
        origin: 'uncaughtException',
        errorName: 'Error',
        code: 'ECONNRESET',
        stack: expect.any(String),
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
    expect(ESCAPED_ERROR_EXIT_CODE).not.toBe(0);
  });

  it('logs an unhandled rejection the same way, naming a non-error by its type', async () => {
    const { target, lines, exited } = install();

    target.emit('unhandledRejection', SECRET);
    await exited;

    expect(lines).toEqual([{ origin: 'unhandledRejection', errorName: 'string' }]);
  });

  it('exits even when writing the line fails', async () => {
    const { target, exits, exited } = install(() => {
      throw new Error('stdout closed');
    });

    target.emit('uncaughtException', new Error(SECRET));
    await exited;

    expect(exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });

  it('writes one line and exits once when a second error arrives while the process ends', async () => {
    const { target, lines, exits, exited } = install();

    target.emit('uncaughtException', new Error('first'));
    target.emit('unhandledRejection', new Error('second'));
    await exited;

    expect(lines).toHaveLength(1);
    expect(exits).toEqual([ESCAPED_ERROR_EXIT_CODE]);
  });
});
