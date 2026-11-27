import { describe, expect, it } from 'bun:test';
import {
  CheckConstraintViolationException,
  DriverException,
  ForeignKeyConstraintViolationException,
  UniqueConstraintViolationException,
} from '@mikro-orm/core';
import {
  DomainError,
  DuplicateTransactionError,
  InsufficientFundsError,
  PersistenceError,
  WalletAlreadyExistsError,
} from '../shared/errors.ts';
import {
  isUniqueViolation,
  NestedTransactionError,
  TransactionRequiredError,
  toPersistenceError,
  violatedConstraint,
} from './persistence-errors.ts';

/**
 * The error `pg` raises for a server ErrorResponse, field by field as its parser builds it: an
 * Error named "error" (lowercase) with the parsed severity, message length and fields.
 */
function pgError(
  fields: { code?: string; constraint?: string; message?: string; detail?: string } = {},
): Error {
  return Object.assign(new Error(fields.message ?? 'server error'), {
    name: 'error',
    length: 120,
    severity: 'ERROR',
    code: fields.code,
    detail: fields.detail,
    constraint: fields.constraint,
    table: 'wallets',
  });
}

const PLAYER = 'player-7c1f-secret';
const DUPLICATE_DETAIL = `Key (player_id, currency)=(${PLAYER}, BRL) already exists.`;
const FAILING_ROW_DETAIL = `Failing row contains (${PLAYER}, BRL, -123.45, 1).`;

/** Every string a log line could take from `error`: message, stack and each field. */
function everythingIn(error: unknown): string {
  const own = error instanceof Error ? Object.getOwnPropertyNames(error) : [];
  const values = own.map((key) => String((error as Record<string, unknown>)[key]));
  return [String(error), ...values, JSON.stringify(error)].join('\n');
}

describe('programming errors', () => {
  it.each([
    ['TransactionRequiredError', TransactionRequiredError],
    ['NestedTransactionError', NestedTransactionError],
  ] as const)('%s is a plain Error with a default message', (name, ErrorClass) => {
    const error = new ErrorClass();

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ErrorClass);
    expect(error).not.toBeInstanceOf(DomainError);
    expect(error.name).toBe(name);
    expect(error.message.length).toBeGreaterThan(0);
  });

  it('keeps an explicit message', () => {
    expect(new TransactionRequiredError('write outside run').message).toBe('write outside run');
    expect(new NestedTransactionError('nested').message).toBe('nested');
  });
});

describe('violatedConstraint', () => {
  it('reads the constraint of a unique violation wrapped by MikroORM', () => {
    const error = new UniqueConstraintViolationException(
      pgError({ code: '23505', constraint: 'wallets_player_currency_key' }),
    );

    expect(violatedConstraint(error)).toBe('wallets_player_currency_key');
  });

  it('reads the constraint of a check violation wrapped by MikroORM', () => {
    const error = new CheckConstraintViolationException(
      pgError({ code: '23514', constraint: 'wallets_balance_non_negative' }),
    );

    expect(violatedConstraint(error)).toBe('wallets_balance_non_negative');
  });

  it('reads the constraint of a foreign key violation wrapped by MikroORM', () => {
    const error = new ForeignKeyConstraintViolationException(
      pgError({ code: '23503', constraint: 'wager_transactions_wallet_fkey' }),
    );

    expect(violatedConstraint(error)).toBe('wager_transactions_wallet_fkey');
  });

  it('reads the CONSTRAINT a trigger raised, which MikroORM wraps as a plain DriverException', () => {
    const error = new DriverException(pgError({ code: '23000', constraint: 'wallets_no_delete' }));

    expect(violatedConstraint(error)).toBe('wallets_no_delete');
  });

  it('reads the constraint of an unwrapped pg error, as a failing COMMIT raises it', () => {
    const error = pgError({ code: '23000', constraint: 'wallets_balance_has_ledger_entry' });

    expect(violatedConstraint(error)).toBe('wallets_balance_has_ledger_entry');
  });

  it.each([
    ['a non-integrity error that names a constraint', pgError({ code: '42P01', constraint: 'x' })],
    ['an integrity error without a constraint', pgError({ code: '23502' })],
    ['an integrity error with an empty constraint', pgError({ code: '23505', constraint: '' })],
    ['an error without a code', pgError({ constraint: 'wallets_pkey' })],
    ['a plain Error', new Error('boom')],
    ['a non-string constraint', Object.assign(new Error('x'), { code: '23505', constraint: 7 })],
    ['a string', 'wallets_pkey'],
    ['undefined', undefined],
    ['null', null],
  ])('returns undefined for %s', (_label, error) => {
    expect(violatedConstraint(error)).toBeUndefined();
  });
});

describe('isUniqueViolation', () => {
  const unique = new UniqueConstraintViolationException(
    pgError({ code: '23505', constraint: 'wager_transactions_idempotency_key_key' }),
  );

  it('is true for a unique violation of that constraint', () => {
    expect(isUniqueViolation(unique, 'wager_transactions_idempotency_key_key')).toBe(true);
  });

  it('is false for a unique violation of another constraint', () => {
    expect(isUniqueViolation(unique, 'wager_transactions_provider_external_key')).toBe(false);
  });

  it('is false for another kind of violation of the same name', () => {
    const check = pgError({ code: '23514', constraint: 'wager_transactions_idempotency_key_key' });

    expect(isUniqueViolation(check, 'wager_transactions_idempotency_key_key')).toBe(false);
  });

  it('is false for something that is not a database error', () => {
    expect(isUniqueViolation(new Error('boom'), 'wallets_pkey')).toBe(false);
    expect(isUniqueViolation(undefined, 'wallets_pkey')).toBe(false);
  });
});

describe('toPersistenceError', () => {
  function converted(error: unknown): PersistenceError {
    const result = toPersistenceError(error);
    expect(result).toBeInstanceOf(PersistenceError);
    return result as PersistenceError;
  }

  it.each([
    [
      'a unique violation wrapped by MikroORM',
      new UniqueConstraintViolationException(
        pgError({
          code: '23505',
          constraint: 'wallets_player_currency_key',
          message: `duplicate key value violates unique constraint\n - detail: ${DUPLICATE_DETAIL}`,
          detail: DUPLICATE_DETAIL,
        }),
      ),
      { code: '23505', constraint: 'wallets_player_currency_key', table: 'wallets' },
    ],
    [
      'a check violation wrapped by MikroORM',
      new CheckConstraintViolationException(
        pgError({
          code: '23514',
          constraint: 'wallets_balance_non_negative',
          message: `new row violates check constraint\n - detail: ${FAILING_ROW_DETAIL}`,
          detail: FAILING_ROW_DETAIL,
        }),
      ),
      { code: '23514', constraint: 'wallets_balance_non_negative', table: 'wallets' },
    ],
    [
      'a foreign key violation wrapped by MikroORM',
      new ForeignKeyConstraintViolationException(
        pgError({ code: '23503', constraint: 'wager_transactions_wallet_fkey' }),
      ),
      { code: '23503', constraint: 'wager_transactions_wallet_fkey', table: 'wallets' },
    ],
    [
      'a trigger RAISE, which MikroORM wraps as a plain DriverException',
      new DriverException(pgError({ code: '23000', constraint: 'wallets_no_delete' })),
      { code: '23000', constraint: 'wallets_no_delete', table: 'wallets' },
    ],
    [
      'a raw pg error, as a deferred trigger raises it at COMMIT',
      pgError({ code: '23000', constraint: 'wallets_balance_has_ledger_entry' }),
      { code: '23000', constraint: 'wallets_balance_has_ledger_entry', table: 'wallets' },
    ],
    [
      'a raw pg error without a constraint',
      pgError({ code: '57P01', message: 'terminating connection due to administrator command' }),
      { code: '57P01', constraint: undefined, table: 'wallets' },
    ],
  ])('converts %s, keeping code, constraint and table', (_label, error, fields) => {
    const result = converted(error);

    expect({ code: result.code, constraint: result.constraint, table: result.table }).toEqual(
      fields,
    );
  });

  it('drops the message, the detail and the original error, which name the player', () => {
    const original = new UniqueConstraintViolationException(
      pgError({
        code: '23505',
        constraint: 'wallets_player_currency_key',
        message: `duplicate key value violates unique constraint\n - detail: ${DUPLICATE_DETAIL}`,
        detail: DUPLICATE_DETAIL,
      }),
    );
    expect(everythingIn(original)).toContain(PLAYER);

    const result = converted(original);

    expect(result.message).toBe(
      'database error 23505 on constraint wallets_player_currency_key in table wallets',
    );
    expect(result.cause).toBeUndefined();
    expect(everythingIn(result)).not.toContain(PLAYER);
    expect(everythingIn(result)).not.toContain('duplicate key');
  });

  it('drops the failing row of a CHECK violation, which holds the player and the balance', () => {
    const result = converted(
      new CheckConstraintViolationException(
        pgError({
          code: '23514',
          constraint: 'wallets_balance_non_negative',
          message: `new row violates check constraint\n - detail: ${FAILING_ROW_DETAIL}`,
          detail: FAILING_ROW_DETAIL,
        }),
      ),
    );

    expect(everythingIn(result)).not.toContain(PLAYER);
    expect(everythingIn(result)).not.toContain('-123.45');
  });

  it('keeps the driver code of a wrapped connection error, which has no SQLSTATE', () => {
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
      code: 'ECONNREFUSED',
      errno: -111,
      syscall: 'connect',
    });

    const result = converted(new DriverException(refused));

    expect(result.code).toBe('ECONNREFUSED');
    expect(result.constraint).toBeUndefined();
    expect(result.table).toBeUndefined();
    expect(result.message).toBe('database error ECONNREFUSED');
  });

  it.each([
    ['no code', new DriverException(new Error('lost'))],
    [
      'a code that is not a plain name',
      new DriverException(Object.assign(pgError(), { code: `23505 ${PLAYER}` })),
    ],
  ])('uses UNKNOWN for a driver error with %s', (_label, error) => {
    const result = converted(error);

    expect(result.code).toBe('UNKNOWN');
    expect(everythingIn(result)).not.toContain(PLAYER);
  });

  it('leaves out a constraint or table that is not a plain identifier', () => {
    const error = new DriverException(
      Object.assign(pgError({ code: '23000' }), {
        constraint: `name with ${PLAYER}`,
        table: { name: 'wallets' },
      }),
    );

    const result = converted(error);

    expect(result.constraint).toBeUndefined();
    expect(result.table).toBeUndefined();
    expect(everythingIn(result)).not.toContain(PLAYER);
  });

  it('keeps violatedConstraint and isUniqueViolation working on the converted error', () => {
    const unique = converted(
      new UniqueConstraintViolationException(
        pgError({ code: '23505', constraint: 'wager_transactions_idempotency_key_key' }),
      ),
    );
    const deferred = converted(pgError({ code: '23000', constraint: 'wallets_no_delete' }));

    expect(violatedConstraint(unique)).toBe('wager_transactions_idempotency_key_key');
    expect(isUniqueViolation(unique, 'wager_transactions_idempotency_key_key')).toBe(true);
    expect(violatedConstraint(deferred)).toBe('wallets_no_delete');
    expect(isUniqueViolation(deferred, 'wallets_no_delete')).toBe(false);
  });

  const domainError = new InsufficientFundsError('not enough balance');
  const typed = new WalletAlreadyExistsError('taken', {
    cause: new PersistenceError({ code: '23505' }),
  });
  const duplicate = new DuplicateTransactionError('IDEMPOTENCY_KEY');
  const alreadyConverted = new PersistenceError({ code: '23505', constraint: 'wallets_pkey' });

  it.each([
    ['a domain error', domainError],
    ['a typed persistence error', typed],
    ['a DuplicateTransactionError', duplicate],
    ['a PersistenceError', alreadyConverted],
    ['TransactionRequiredError', new TransactionRequiredError()],
    ['NestedTransactionError', new NestedTransactionError()],
    ['a plain Error', new Error('work failed')],
    [
      'a socket error whose code also has five letters',
      Object.assign(new Error('write EPIPE'), { code: 'EPIPE', errno: -32, syscall: 'write' }),
    ],
    [
      'a raw connection error from BEGIN, which MikroORM does not wrap',
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' }),
    ],
    [
      'an Error with an SQLSTATE code but nothing else pg sets',
      Object.assign(new Error('x'), { code: '23505', constraint: 'wallets_pkey' }),
    ],
    [
      'an Error named "error" with an SQLSTATE but no severity',
      Object.assign(new Error('x'), { name: 'error', length: 10, code: '23505' }),
    ],
    [
      'an Error named "error" with a severity but no length',
      Object.assign(new Error('x'), { name: 'error', severity: 'ERROR', code: '23505' }),
    ],
    [
      'a pg-shaped error whose code is not an SQLSTATE',
      Object.assign(pgError(), { code: 'EPIPE1' }),
    ],
    [
      'a plain object with every pg field',
      { name: 'error', severity: 'ERROR', length: 10, code: '23505', constraint: 'wallets_pkey' },
    ],
    ['a string', 'database error'],
    ['undefined', undefined],
    ['null', null],
  ])('returns %s as the same value', (_label, value) => {
    expect(toPersistenceError(value)).toBe(value);
  });
});
