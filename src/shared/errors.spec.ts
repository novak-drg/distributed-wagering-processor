import { describe, expect, it } from 'bun:test';
import {
  BalanceLimitExceededError,
  ConcurrentModificationError,
  CurrencyMismatchError,
  DomainError,
  DuplicateTransactionError,
  InsufficientFundsError,
  InvalidCommandError,
  InvalidLedgerEntryError,
  InvalidMessageStateError,
  InvalidMoneyError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  InvalidWalletError,
  PersistenceError,
  TransientFailureError,
  type TransientFailureReason,
  WalletAlreadyExistsError,
} from './errors.ts';

const errorClasses = [
  ['InvalidMoneyError', InvalidMoneyError, 'INVALID_MONEY'],
  ['CurrencyMismatchError', CurrencyMismatchError, 'CURRENCY_MISMATCH'],
  ['InsufficientFundsError', InsufficientFundsError, 'INSUFFICIENT_FUNDS'],
  ['BalanceLimitExceededError', BalanceLimitExceededError, 'BALANCE_LIMIT_EXCEEDED'],
  ['InvalidTransactionStateError', InvalidTransactionStateError, 'INVALID_TRANSACTION_STATE'],
  ['InvalidLedgerEntryError', InvalidLedgerEntryError, 'INVALID_LEDGER_ENTRY'],
  ['InvalidWalletError', InvalidWalletError, 'INVALID_WALLET'],
  ['InvalidWagerTransactionError', InvalidWagerTransactionError, 'INVALID_WAGER_TRANSACTION'],
  ['InvalidMessageStateError', InvalidMessageStateError, 'INVALID_MESSAGE_STATE'],
  ['WalletAlreadyExistsError', WalletAlreadyExistsError, 'WALLET_ALREADY_EXISTS'],
  ['ConcurrentModificationError', ConcurrentModificationError, 'CONCURRENT_MODIFICATION'],
] as const;

describe('domain errors', () => {
  it.each(errorClasses)(
    '%s is a DomainError with a stable name and code',
    (name, ErrorClass, code) => {
      const error = new ErrorClass('something went wrong');

      expect(error).toBeInstanceOf(DomainError);
      expect(error).toBeInstanceOf(Error);
      expect(error).toBeInstanceOf(ErrorClass);
      expect(error.name).toBe(name);
      expect(error.code).toBe(code);
      expect(error.message).toBe('something went wrong');
    },
  );

  it('uses a distinct code for every error class', () => {
    const codes = [
      ...errorClasses.map(([, , code]) => code),
      new DuplicateTransactionError('OPENING').code,
    ];

    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('DuplicateTransactionError', () => {
  it.each(['IDEMPOTENCY_KEY', 'EXTERNAL_TRANSACTION_ID', 'REVERSAL', 'OPENING'] as const)(
    'carries the %s conflict',
    (conflict) => {
      const error = new DuplicateTransactionError(conflict);

      expect(error).toBeInstanceOf(DomainError);
      expect(error).toBeInstanceOf(DuplicateTransactionError);
      expect(error.name).toBe('DuplicateTransactionError');
      expect(error.code).toBe('DUPLICATE_TRANSACTION');
      expect(error.conflict).toBe(conflict);
      expect(error.message).toContain(conflict);
    },
  );

  it('keeps an explicit message', () => {
    const error = new DuplicateTransactionError('REVERSAL', 'already reversed');

    expect(error.conflict).toBe('REVERSAL');
    expect(error.message).toBe('already reversed');
    expect(error.cause).toBeUndefined();
  });

  it('keeps the cause next to the default message', () => {
    const cause = new Error('duplicate key value violates unique constraint');

    const error = new DuplicateTransactionError('IDEMPOTENCY_KEY', undefined, { cause });

    expect(error.conflict).toBe('IDEMPOTENCY_KEY');
    expect(error.message).toContain('IDEMPOTENCY_KEY');
    expect(error.cause).toBe(cause);
  });

  it('keeps the cause next to an explicit message', () => {
    const cause = new Error('duplicate key value violates unique constraint');

    const error = new DuplicateTransactionError('REVERSAL', 'already reversed', { cause });

    expect(error.message).toBe('already reversed');
    expect(error.cause).toBe(cause);
  });
});

describe('PersistenceError', () => {
  it('is a plain Error, not a DomainError', () => {
    const error = new PersistenceError({ code: '23505' });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PersistenceError);
    expect(error).not.toBeInstanceOf(DomainError);
    expect(error.name).toBe('PersistenceError');
  });

  it('carries the code, the constraint and the table', () => {
    const error = new PersistenceError({
      code: '23505',
      constraint: 'wallets_player_currency_key',
      table: 'wallets',
    });

    expect(error.code).toBe('23505');
    expect(error.constraint).toBe('wallets_player_currency_key');
    expect(error.table).toBe('wallets');
  });

  it.each([
    [{ code: '23505' }, 'database error 23505'],
    [
      { code: '23505', constraint: 'wallets_player_currency_key' },
      'database error 23505 on constraint wallets_player_currency_key',
    ],
    [{ code: '22001', table: 'wallets' }, 'database error 22001 in table wallets'],
    [
      { code: '23000', constraint: 'wallets_no_delete', table: 'wallets' },
      'database error 23000 on constraint wallets_no_delete in table wallets',
    ],
    [{ code: 'ECONNREFUSED' }, 'database error ECONNREFUSED'],
  ])('builds the message %p from its fields only', (fields, message) => {
    expect(new PersistenceError(fields).message).toBe(message);
  });

  it('leaves the optional fields undefined when they are not given', () => {
    const error = new PersistenceError({ code: '08P01' });

    expect(error.constraint).toBeUndefined();
    expect(error.table).toBeUndefined();
  });

  it('keeps no cause and nothing but its own fields', () => {
    // Anything extra a caller passes is not copied: only code, constraint and table are read.
    const fields = {
      code: '23514',
      constraint: 'wallets_balance_non_negative',
      table: 'wallets',
      detail: 'Failing row contains (player-1, -5.00)',
      cause: new Error('Failing row contains (player-1, -5.00)'),
    };

    const error = new PersistenceError(fields);

    expect(error.cause).toBeUndefined();
    expect('detail' in error).toBe(false);
    expect(JSON.stringify(error)).not.toContain('player-1');
    expect(String(error.stack)).not.toContain('player-1');
    expect(error.message).not.toContain('player-1');
  });
});

describe('InvalidCommandError', () => {
  it('is a plain Error, not a DomainError, that keeps the given message', () => {
    const error = new InvalidCommandError('amount must have exactly 2 decimal places');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(InvalidCommandError);
    expect(error).not.toBeInstanceOf(DomainError);
    expect(error.name).toBe('InvalidCommandError');
    expect(error.message).toBe('amount must have exactly 2 decimal places');
    expect(error.cause).toBeUndefined();
  });
});

describe('TransientFailureError', () => {
  const reasons: TransientFailureReason[] = [
    'DEADLOCK',
    'SERIALIZATION_FAILURE',
    'LOCK_TIMEOUT',
    'STATEMENT_TIMEOUT',
    'IDLE_IN_TRANSACTION_TIMEOUT',
    'CONNECTION',
    'DATABASE_UNAVAILABLE',
    'TOO_MANY_CONNECTIONS',
    'POOL_EXHAUSTED',
    'IDENTITY_PROVIDER_UNAVAILABLE',
  ];

  it.each(reasons)('carries the %s reason and the code', (reason) => {
    const error = new TransientFailureError(reason, '55P03');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).not.toBeInstanceOf(DomainError);
    expect(error).not.toBeInstanceOf(PersistenceError);
    expect(error.name).toBe('TransientFailureError');
    expect(error.reason).toBe(reason);
    expect(error.code).toBe('55P03');
  });

  it('builds its message from the reason and the code only', () => {
    const error = new TransientFailureError('LOCK_TIMEOUT', '55P03');

    expect(error.message).toBe('transient failure LOCK_TIMEOUT (code 55P03)');
    expect(error.cause).toBeUndefined();
    expect(error.message).not.toContain('canceling statement due to lock timeout');
    expect(JSON.stringify(error)).not.toContain('lock timeout');
  });
});
