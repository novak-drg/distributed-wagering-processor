import { describe, expect, it } from 'bun:test';
import { safeErrorFields, safeErrorFieldsWithoutStack } from './error-fields.ts';
import {
  ConcurrentModificationError,
  InsufficientFundsError,
  PersistenceError,
  TransientFailureError,
} from './errors.ts';

const SECRET = 'secret-value-5150';

function withoutStack(fields: Record<string, unknown>): Record<string, unknown> {
  const { stack: _stack, ...rest } = fields;
  return rest;
}

describe('safeErrorFields', () => {
  it('keeps the reason and the code of a transient failure', () => {
    const fields = safeErrorFields(new TransientFailureError('LOCK_TIMEOUT', '55P03'));

    expect(withoutStack(fields)).toEqual({
      errorName: 'TransientFailureError',
      code: '55P03',
      reason: 'LOCK_TIMEOUT',
    });
    expect(typeof fields.stack).toBe('string');
  });

  it('keeps the code and the constraint of a persistence error, never its table', () => {
    const error = new PersistenceError({
      code: '23514',
      constraint: 'wallets_balance_check',
      table: 'wallets',
    });

    expect(withoutStack(safeErrorFields(error))).toEqual({
      errorName: 'PersistenceError',
      code: '23514',
      constraint: 'wallets_balance_check',
    });
    expect(withoutStack(safeErrorFields(new PersistenceError({ code: '23505' })))).toEqual({
      errorName: 'PersistenceError',
      code: '23505',
    });
  });

  it('keeps the code of a domain error, not its message', () => {
    const fields = safeErrorFields(new InsufficientFundsError(SECRET));

    expect(withoutStack(fields)).toEqual({
      errorName: 'InsufficientFundsError',
      code: 'INSUFFICIENT_FUNDS',
    });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
    expect(withoutStack(safeErrorFields(new ConcurrentModificationError(SECRET)))).toEqual({
      errorName: 'ConcurrentModificationError',
      code: 'CONCURRENT_MODIFICATION',
    });
  });

  it('keeps the code of a Node error and the Code of an AWS SDK error', () => {
    const node = Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), {
      code: 'ECONNREFUSED',
    });
    const sdk = Object.assign(new Error(SECRET), {
      name: 'QueueDoesNotExist',
      Code: 'AWS.SimpleQueueService.NonExistentQueue',
    });

    expect(withoutStack(safeErrorFields(node))).toEqual({
      errorName: 'Error',
      code: 'ECONNREFUSED',
    });
    expect(withoutStack(safeErrorFields(sdk))).toEqual({
      errorName: 'QueueDoesNotExist',
      code: 'AWS.SimpleQueueService.NonExistentQueue',
    });
    expect(JSON.stringify([safeErrorFields(node), safeErrorFields(sdk)])).not.toContain(SECRET);
  });

  it.each([
    ['a code that is not a short token', { code: `x ${SECRET}` }],
    ['a code of 65 characters', { code: 'c'.repeat(65) }],
    ['a numeric code', { code: 42 }],
    ['no code', {}],
  ])('leaves out %s', (_label, extra) => {
    const fields = safeErrorFields(Object.assign(new Error(SECRET), extra));

    expect(fields).not.toContainKey('code');
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it('never keeps the message, a detail or the cause', () => {
    const error = Object.assign(
      new Error(`first line ${SECRET}`, { cause: new Error(`cause ${SECRET}`) }),
      { detail: SECRET, reason: SECRET, constraint: SECRET },
    );

    const fields = safeErrorFields(error);

    expect(Object.keys(fields).sort()).toEqual(['errorName', 'stack']);
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it('keeps only the stack frames of a message of several lines', () => {
    const error = new Error(`first line\n${SECRET}\n   ${SECRET} again\nleak at 5pm ${SECRET}`);

    const stack = String(safeErrorFields(error).stack);

    expect(stack).not.toContain(SECRET);
    expect(stack).toContain('at ');
    for (const line of stack.split('\n')) {
      expect(line.trimStart().startsWith('at ')).toBe(true);
    }
  });

  it('drops the lines of a message that look like frames, keeping the real frames', () => {
    const error = new Error(
      'boom SECRET\n    at balance 13.37 (leak:1:1)\nat idempotency SECRETKEY',
    );

    const stack = String(safeErrorFields(error).stack);

    for (const leaked of ['SECRET', '13.37', 'SECRETKEY', 'balance', 'idempotency']) {
      expect(stack).not.toContain(leaked);
    }
    expect(stack.split('\n').length).toBeGreaterThan(0);
    expect(stack).toContain('error-fields.spec.ts');
  });

  it('drops the header of a renamed error and of one without a message or a name', () => {
    const renamed = Object.assign(new Error(`one\nat ${SECRET} (x:1:1)`), { name: 'TimeoutError' });
    const readBeforeRename = new Error(`two\nat ${SECRET} (x:1:1)`);
    void readBeforeRename.stack;
    readBeforeRename.name = 'LaterName';
    const nameless = Object.assign(new Error(`three\nat ${SECRET} (x:1:1)`), { name: '' });

    for (const error of [renamed, readBeforeRename, nameless]) {
      const stack = String(safeErrorFields(error).stack);

      expect(stack).not.toContain(SECRET);
      expect(stack).toContain('error-fields.spec.ts');
    }
    expect(String(safeErrorFields(new Error('')).stack)).toContain('error-fields.spec.ts');
  });

  it('keeps every frame of a common error', () => {
    const error = new TypeError('cannot read properties of undefined');
    const frames = (error.stack ?? '').split('\n').slice(1);

    expect(frames.length).toBeGreaterThan(0);
    expect(safeErrorFields(error).stack).toBe(frames.join('\n'));
  });

  it('keeps the frames of a stack that does not start with its header', () => {
    const error = new Error(SECRET);
    error.stack = `Something else\n    at first (a.ts:1:1)\n    at second (b.ts:2:2)`;

    expect(safeErrorFields(error).stack).toBe('    at first (a.ts:1:1)\n    at second (b.ts:2:2)');
  });

  it.each([
    [
      'a message changed before the stack is read',
      () => {
        const error = new Error(`a\nat ${SECRET} (x:1:1)`);
        error.message = 'changed';
        return error;
      },
    ],
    [
      'a message prefixed after the error is built',
      () => {
        const error = new Error(`a\n    at ${SECRET} (x:1:1)`);
        error.message = `context: ${error.message}`;
        return error;
      },
    ],
    [
      'a name set by a class field',
      () => {
        class TimeoutError extends Error {
          override readonly name = 'TimeoutError';
        }
        return new TimeoutError(`m\nat ${SECRET} (x:1:1)`);
      },
    ],
    [
      'a message changed after the stack was read',
      () => {
        const error = new Error(`m\n  at ${SECRET} (x:1:1)`);
        void error.stack;
        error.message = 'z';
        return error;
      },
    ],
    ['an AggregateError', () => new AggregateError([new Error(SECRET)], `agg\nat ${SECRET}`)],
    ['a cause', () => new Error('top', { cause: new Error(`inner\nat ${SECRET}`) })],
    ['a DOMException', () => new DOMException(`dom\nat ${SECRET}`, 'AbortError')],
    [
      'the stack of another error appended to its own',
      () => {
        const error = new Error(`x\nat ${SECRET}`);
        error.stack += `\n\nCaused by: Error: y\n    at ${SECRET}2 (y:1:1)`;
        return error;
      },
    ],
    ['a line indented with a tab', () => new Error(`m\n\tat ${SECRET}`)],
    ['an empty first line', () => new Error(`\nat ${SECRET}`)],
    ['a message that starts with "at "', () => new Error(`at ${SECRET} (x:1:1)\nat ${SECRET}`)],
    [
      'a stack that is not a string',
      () => {
        const error = new Error(SECRET);
        (error as { stack: unknown }).stack = 42;
        return error;
      },
    ],
  ])('keeps nothing of the message with %s', (_label, build) => {
    const fields = safeErrorFields(build());

    expect(JSON.stringify(fields)).not.toContain(SECRET);
    for (const line of String(fields.stack ?? '').split('\n')) {
      expect(line === '' || line.startsWith('    at ')).toBe(true);
    }
  });

  it('keeps the frames Bun and V8 write, and drops lines that only look like them', () => {
    const frames = [
      '    at <anonymous> (C:\\app\\src\\shared\\error-fields.spec.ts:12:34)',
      '    at new Wallet (/app/src/wallet/domain/wallet.ts:73:20)',
      '    at C:\\app\\src\\main.ts:3:7',
      '    at map (native:1:11)',
      '    at processTicksAndRejections (native:7:39)',
      '    at eval (unknown)',
      '    at anonymous (file:///app/src/main.ts:3:17)',
      '    at Array.map (<anonymous>)',
      '    at async Promise.all (index 0)',
      '    at async /app/dist/main.js:10:5',
      '    at node:internal/process/task_queues:95:5',
      '    at Object.<anonymous> (/app/node_modules/pg/lib/client.js:707:23)',
    ];
    const lookalikes = [
      `    at ${SECRET} (x:1:1)`,
      `    at ${SECRET} 13.37 leak:1:1`,
      `  at ${SECRET} (/app/a.ts:1:1)`,
      `at ${SECRET} (/app/a.ts:1:1)`,
      `    at ${SECRET}`,
      `    at ${SECRET} (/app/a.ts:1:1) and more`,
    ];
    const error = new Error(SECRET);
    error.stack = ['Error: other', ...lookalikes, ...frames].join('\n');

    expect(safeErrorFields(error).stack).toBe(frames.join('\n'));
  });

  it('leaves the stack out when there are no frames', () => {
    const error = new Error(SECRET);
    error.stack = `Error: ${SECRET}\n${SECRET}`;

    expect(safeErrorFields(error)).toEqual({ errorName: 'Error' });
  });

  it('names something thrown that is not an Error by its type', () => {
    expect(safeErrorFields(SECRET)).toEqual({ errorName: 'string' });
    expect(safeErrorFields(undefined)).toEqual({ errorName: 'undefined' });
    expect(safeErrorFields({ message: SECRET })).toEqual({ errorName: 'object' });
  });
});

describe('safeErrorFieldsWithoutStack', () => {
  it('gives the fields of safeErrorFields except the stack', () => {
    const error = new TransientFailureError('LOCK_TIMEOUT', '55P03');

    expect(safeErrorFieldsWithoutStack(error)).toEqual({
      errorName: 'TransientFailureError',
      code: '55P03',
      reason: 'LOCK_TIMEOUT',
    });
    expect(safeErrorFields(error).stack).toBeDefined();
  });
});
