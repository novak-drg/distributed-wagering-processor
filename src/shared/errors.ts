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

/** A credit would take the balance above the largest amount Money holds (NUMERIC(19,2)). */
export class BalanceLimitExceededError extends DomainError {
  override readonly name = 'BalanceLimitExceededError';
  readonly code = 'BALANCE_LIMIT_EXCEEDED';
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

/** A wallet for the same playerId and currency already exists. */
export class WalletAlreadyExistsError extends DomainError {
  override readonly name = 'WalletAlreadyExistsError';
  readonly code = 'WALLET_ALREADY_EXISTS';
}

/** Which uniqueness of a wager transaction was violated. */
export type DuplicateTransactionConflict =
  | 'IDEMPOTENCY_KEY'
  | 'EXTERNAL_TRANSACTION_ID'
  | 'REVERSAL'
  | 'OPENING';

/**
 * A wager transaction collided with one already stored. The SQL transaction that raised it is no
 * longer usable: the caller lets it roll back and decides outside of it.
 */
export class DuplicateTransactionError extends DomainError {
  override readonly name = 'DuplicateTransactionError';
  readonly code = 'DUPLICATE_TRANSACTION';

  constructor(
    readonly conflict: DuplicateTransactionConflict,
    message?: string,
    options?: ErrorOptions,
  ) {
    super(message ?? `a wager transaction with the same ${conflict} already exists`, options);
  }
}

/** A guarded UPDATE matched no row: the stored state is not the one the caller started from. */
export class ConcurrentModificationError extends DomainError {
  override readonly name = 'ConcurrentModificationError';
  readonly code = 'CONCURRENT_MODIFICATION';
}

export interface PersistenceErrorFields {
  /** The SQLSTATE, or the driver's own code when the failure has none. */
  readonly code: string;
  readonly constraint?: string;
  readonly table?: string;
}

/**
 * A database failure reduced to what is safe to log. The driver's message and detail repeat the
 * values of the offending row (a duplicate key, the whole row of a failed CHECK), so neither is
 * kept, and the original error is not kept either: the message is built from these fields only.
 */
export class PersistenceError extends Error {
  override readonly name = 'PersistenceError';
  readonly code: string;
  readonly constraint?: string;
  readonly table?: string;

  constructor(fields: PersistenceErrorFields) {
    super(persistenceErrorMessage(fields));
    this.code = fields.code;
    this.constraint = fields.constraint;
    this.table = fields.table;
  }
}

function persistenceErrorMessage({ code, constraint, table }: PersistenceErrorFields): string {
  const onConstraint = constraint === undefined ? '' : ` on constraint ${constraint}`;
  const inTable = table === undefined ? '' : ` in table ${table}`;
  return `database error ${code}${onConstraint}${inTable}`;
}

/** Input that fails a domain factory before any I/O. Mapped to 400. */
export class InvalidCommandError extends Error {
  override readonly name = 'InvalidCommandError';

  /** Takes the domain error's message only, which never repeats input values. */
  constructor(message: string) {
    super(message);
  }
}

export type TransientFailureReason =
  | 'DEADLOCK'
  | 'SERIALIZATION_FAILURE'
  | 'LOCK_TIMEOUT'
  | 'STATEMENT_TIMEOUT'
  | 'IDLE_IN_TRANSACTION_TIMEOUT'
  | 'CONNECTION'
  | 'DATABASE_UNAVAILABLE'
  | 'TOO_MANY_CONNECTIONS'
  | 'POOL_EXHAUSTED'
  /** The identity provider's keys could not be fetched to verify an access token. */
  | 'IDENTITY_PROVIDER_UNAVAILABLE';

/**
 * A failure that a retry with the same request can overcome. When it happened during the commit,
 * the outcome may be unknown; resending the same request with the same key is still safe, because
 * a committed one comes back as a replay. `code` is the SQLSTATE, the driver's own code or the code
 * of the failed key fetch; the original message is never kept.
 */
export class TransientFailureError extends Error {
  override readonly name = 'TransientFailureError';

  constructor(
    readonly reason: TransientFailureReason,
    readonly code: string,
  ) {
    super(`transient failure ${reason} (code ${code})`);
  }
}
