import { describe, expect, it } from 'bun:test';
import {
  DeadlockException,
  DriverException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import {
  DomainError,
  InsufficientFundsError,
  PersistenceError,
  type TransientFailureReason,
} from '../shared/errors.ts';
import { toPersistenceError } from './persistence-errors.ts';
import { classifyTransientFailure } from './transient-failures.ts';

/** The error `pg` raises for a server ErrorResponse: an Error named "error" with parsed fields. */
function pgError(code: string, message = 'server error'): Error {
  return Object.assign(new Error(message), {
    name: 'error',
    length: 120,
    severity: 'ERROR',
    code,
  });
}

/** A Node socket error, as `net` raises it. */
function nodeError(code: string): Error {
  return Object.assign(new Error(`connect ${code} 127.0.0.1:5432`), {
    code,
    errno: -4078,
    syscall: 'connect',
  });
}

const SQLSTATE_ROWS: ReadonlyArray<readonly [string, TransientFailureReason]> = [
  ['40P01', 'DEADLOCK'],
  ['40001', 'SERIALIZATION_FAILURE'],
  ['55P03', 'LOCK_TIMEOUT'],
  ['57014', 'STATEMENT_TIMEOUT'],
  ['25P03', 'IDLE_IN_TRANSACTION_TIMEOUT'],
  // Class 08, connection exception: the class code and some of its members.
  ['08000', 'CONNECTION'],
  ['08003', 'CONNECTION'],
  ['08006', 'CONNECTION'],
  ['08001', 'CONNECTION'],
  ['08004', 'CONNECTION'],
  ['08P01', 'CONNECTION'],
  ['57P01', 'DATABASE_UNAVAILABLE'],
  ['57P02', 'DATABASE_UNAVAILABLE'],
  ['57P03', 'DATABASE_UNAVAILABLE'],
  ['53300', 'TOO_MANY_CONNECTIONS'],
];

const NODE_CODES = [
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
];

/** The exact messages of `pg` and `pg-pool` errors that carry no code. */
const MESSAGE_ROWS: ReadonlyArray<readonly [string, TransientFailureReason, string]> = [
  ['timeout exceeded when trying to connect', 'POOL_EXHAUSTED', 'POOL_TIMEOUT'],
  ['Connection terminated due to connection timeout', 'CONNECTION', 'CONNECTION_TIMEOUT'],
  ['Connection terminated unexpectedly', 'CONNECTION', 'CONNECTION_TERMINATED'],
  [
    'Client has encountered a connection error and is not queryable',
    'CONNECTION',
    'CONNECTION_LOST',
  ],
  ['Query read timeout', 'CONNECTION', 'QUERY_TIMEOUT'],
];

describe('classifyTransientFailure by SQLSTATE', () => {
  it.each(SQLSTATE_ROWS)('%s wrapped by MikroORM as a DriverException is %s', (code, reason) => {
    expect(classifyTransientFailure(new DriverException(pgError(code)))).toEqual({ reason, code });
  });

  it.each(SQLSTATE_ROWS)('%s as the raw pg error is %s', (code, reason) => {
    expect(classifyTransientFailure(pgError(code))).toEqual({ reason, code });
  });

  it.each(SQLSTATE_ROWS)('%s as a PersistenceError is %s', (code, reason) => {
    expect(classifyTransientFailure(new PersistenceError({ code }))).toEqual({ reason, code });
    expect(classifyTransientFailure(toPersistenceError(pgError(code)))).toEqual({ reason, code });
  });

  it('reads the DeadlockException MikroORM raises for 40P01 and 40001', () => {
    expect(classifyTransientFailure(new DeadlockException(pgError('40P01')))).toEqual({
      reason: 'DEADLOCK',
      code: '40P01',
    });
    expect(classifyTransientFailure(new DeadlockException(pgError('40001')))).toEqual({
      reason: 'SERIALIZATION_FAILURE',
      code: '40001',
    });
  });

  it('keeps the code but never the driver message', () => {
    const failure = classifyTransientFailure(
      new DriverException(pgError('55P03', 'canceling statement due to lock timeout')),
    );

    expect(failure).toEqual({ reason: 'LOCK_TIMEOUT', code: '55P03' });
    expect(JSON.stringify(failure)).not.toContain('canceling');
  });

  it('needs the exact SQLSTATE: other members of the classes and malformed codes are not transient', () => {
    for (const code of ['40002', '55000', '57000', '53000', '40p01', '08', '0800', '080000']) {
      expect(classifyTransientFailure(pgError(code))).toBeUndefined();
      expect(classifyTransientFailure(new PersistenceError({ code }))).toBeUndefined();
    }
  });
});

describe('classifyTransientFailure by Node code', () => {
  it.each(NODE_CODES)('%s from a Node socket error is CONNECTION', (code) => {
    expect(classifyTransientFailure(nodeError(code))).toEqual({ reason: 'CONNECTION', code });
  });

  it.each(NODE_CODES)('%s wrapped by MikroORM as a DriverException is CONNECTION', (code) => {
    expect(classifyTransientFailure(new DriverException(nodeError(code)))).toEqual({
      reason: 'CONNECTION',
      code,
    });
  });

  it.each(NODE_CODES)('%s as a PersistenceError is CONNECTION', (code) => {
    expect(classifyTransientFailure(new PersistenceError({ code }))).toEqual({
      reason: 'CONNECTION',
      code,
    });
  });

  it('is not transient for other Node codes', () => {
    for (const code of ['ENOENT', 'EACCES', 'ERR_INVALID_ARG_TYPE', 'econnrefused']) {
      expect(classifyTransientFailure(nodeError(code))).toBeUndefined();
    }
  });
});

describe('classifyTransientFailure by exact library message', () => {
  it.each(MESSAGE_ROWS)('"%s" as a plain Error is %s', (message, reason, code) => {
    expect(classifyTransientFailure(new Error(message))).toEqual({ reason, code });
  });

  it.each(MESSAGE_ROWS)('"%s" wrapped by MikroORM is %s', (message, reason, code) => {
    expect(classifyTransientFailure(new DriverException(new Error(message)))).toEqual({
      reason,
      code,
    });
  });

  it('matches the whole message only', () => {
    for (const [message] of MESSAGE_ROWS) {
      expect(classifyTransientFailure(new Error(`${message}.`))).toBeUndefined();
      expect(classifyTransientFailure(new Error(`error: ${message}`))).toBeUndefined();
      expect(classifyTransientFailure(new Error(message.toUpperCase()))).toBeUndefined();
    }
    expect(classifyTransientFailure(new Error('timeout'))).toBeUndefined();
    expect(classifyTransientFailure(new Error('Connection terminated'))).toBeUndefined();
  });

  it('returns a new object every time', () => {
    const [message] = MESSAGE_ROWS[0] as (typeof MESSAGE_ROWS)[number];

    expect(classifyTransientFailure(new Error(message))).not.toBe(
      classifyTransientFailure(new Error(message)),
    );
  });
});

describe('classifyTransientFailure on what is not transient', () => {
  it('leaves out an integrity violation (23505) in every form', () => {
    const raw = pgError('23505', 'duplicate key value violates unique constraint');

    expect(classifyTransientFailure(raw)).toBeUndefined();
    expect(classifyTransientFailure(new UniqueConstraintViolationException(raw))).toBeUndefined();
    expect(classifyTransientFailure(new PersistenceError({ code: '23505' }))).toBeUndefined();
  });

  it('leaves out a plain Error and a TypeError', () => {
    expect(classifyTransientFailure(new Error('something broke'))).toBeUndefined();
    expect(classifyTransientFailure(new TypeError('x is not a function'))).toBeUndefined();
  });

  it('leaves out domain errors, whatever their code', () => {
    class DomainErrorWithSqlState extends DomainError {
      readonly code = '40P01';
    }

    expect(classifyTransientFailure(new InsufficientFundsError('no funds'))).toBeUndefined();
    expect(classifyTransientFailure(new DomainErrorWithSqlState('odd'))).toBeUndefined();
  });

  it('leaves out values that are not errors', () => {
    for (const value of [
      undefined,
      null,
      '40P01',
      { code: '40P01' },
      { message: 'Connection terminated unexpectedly' },
    ]) {
      expect(classifyTransientFailure(value)).toBeUndefined();
    }
  });

  it('leaves out an error whose code is not a string', () => {
    expect(
      classifyTransientFailure(Object.assign(new Error('server error'), { code: 40001 })),
    ).toBeUndefined();
  });
});
