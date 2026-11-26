/**
 * Base class for business-rule violations raised by the domain. `code` is stable and
 * machine-readable; `message` is for humans and never carries raw input values.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;
}

export class InvalidMoneyError extends DomainError {
  override readonly name = 'InvalidMoneyError';
  readonly code = 'INVALID_MONEY';
}

export class CurrencyMismatchError extends DomainError {
  override readonly name = 'CurrencyMismatchError';
  readonly code = 'CURRENCY_MISMATCH';
}

export class InsufficientFundsError extends DomainError {
  override readonly name = 'InsufficientFundsError';
  readonly code = 'INSUFFICIENT_FUNDS';
}

export class InvalidTransactionStateError extends DomainError {
  override readonly name = 'InvalidTransactionStateError';
  readonly code = 'INVALID_TRANSACTION_STATE';
}

export class InvalidLedgerEntryError extends DomainError {
  override readonly name = 'InvalidLedgerEntryError';
  readonly code = 'INVALID_LEDGER_ENTRY';
}

export class InvalidWalletError extends DomainError {
  override readonly name = 'InvalidWalletError';
  readonly code = 'INVALID_WALLET';
}

export class InvalidWagerTransactionError extends DomainError {
  override readonly name = 'InvalidWagerTransactionError';
  readonly code = 'INVALID_WAGER_TRANSACTION';
}

export class InvalidMessageStateError extends DomainError {
  override readonly name = 'InvalidMessageStateError';
  readonly code = 'INVALID_MESSAGE_STATE';
}
