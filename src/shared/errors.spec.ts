import { describe, expect, it } from 'bun:test';
import {
  CurrencyMismatchError,
  DomainError,
  InsufficientFundsError,
  InvalidLedgerEntryError,
  InvalidMessageStateError,
  InvalidMoneyError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
  InvalidWalletError,
} from './errors.ts';

const errorClasses = [
  ['InvalidMoneyError', InvalidMoneyError, 'INVALID_MONEY'],
  ['CurrencyMismatchError', CurrencyMismatchError, 'CURRENCY_MISMATCH'],
  ['InsufficientFundsError', InsufficientFundsError, 'INSUFFICIENT_FUNDS'],
  ['InvalidTransactionStateError', InvalidTransactionStateError, 'INVALID_TRANSACTION_STATE'],
  ['InvalidLedgerEntryError', InvalidLedgerEntryError, 'INVALID_LEDGER_ENTRY'],
  ['InvalidWalletError', InvalidWalletError, 'INVALID_WALLET'],
  ['InvalidWagerTransactionError', InvalidWagerTransactionError, 'INVALID_WAGER_TRANSACTION'],
  ['InvalidMessageStateError', InvalidMessageStateError, 'INVALID_MESSAGE_STATE'],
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
    const codes = errorClasses.map(([, , code]) => code);

    expect(new Set(codes).size).toBe(errorClasses.length);
  });
});
