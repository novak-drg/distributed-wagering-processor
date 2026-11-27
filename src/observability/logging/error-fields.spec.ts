import { describe, expect, it } from 'bun:test';
import {
  ConcurrentModificationError,
  InsufficientFundsError,
  PersistenceError,
  TransientFailureError,
} from '../../shared/errors.ts';
import { safeErrorFields } from './error-fields.ts';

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
