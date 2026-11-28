import { exponentialBackoffMs } from '../../shared/backoff.ts';
import { isBlank } from '../../shared/blank.ts';
import { isCorrelationId } from '../../shared/correlation-id.ts';
import {
  CurrencyMismatchError,
  InvalidTransactionStateError,
  InvalidWagerTransactionError,
} from '../../shared/errors.ts';
import type { Money } from '../../shared/money.ts';
import { LedgerDirection } from '../../wallet/domain/ledger-direction.ts';
import { SystemAccount } from '../../wallet/domain/system-account.ts';
import { FailureCode, isInfrastructureFailure } from './failure-code.ts';
import { WagerTransactionKind } from './wager-transaction-kind.ts';
import { WagerTransactionStatus } from './wager-transaction-status.ts';

/** providerId of internal transactions (the wallet opening credit). */
export const INTERNAL_PROVIDER_ID = 'internal';

export interface CreateWagerTransactionProps {
  id: string;
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  payloadHash: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  /** Id at the provider, not the internal id. */
  referenceExternalTransactionId?: string;
  /** Of the request that created it; a later resolution of its reference carries it too. */
  correlationId?: string;
  createdAt: Date;
}

export interface CreateOpeningTransactionProps {
  id: string;
  walletId: string;
  playerId: string;
  money: Money;
  payloadHash: string;
  at: Date;
}

/** The business fields of an OPENING, which its payload hash is computed from. */
export interface OpeningFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
}

export interface WagerTransactionState extends CreateWagerTransactionProps {
  status: WagerTransactionStatus;
  referenceTransactionId?: string;
  failureCode?: FailureCode;
  processedAt?: Date;
  observedBalance?: Money;
  attempts: number;
  nextAttemptAt?: Date;
}

const REQUIRED_STRINGS = [
  'id',
  'providerId',
  'externalTransactionId',
  'idempotencyKey',
  'payloadHash',
  'walletId',
  'playerId',
  'roundId',
  'gameId',
] as const;

/**
 * A provider operation on a wallet. Valid transitions are documented on WagerTransactionStatus.
 * Every transition validates all its preconditions before changing any field, so a call that
 * throws leaves the transaction unchanged.
 */
export class WagerTransaction {
  readonly id: string;
  readonly providerId: string;
  readonly externalTransactionId: string;
  readonly idempotencyKey: string;
  readonly payloadHash: string;
  readonly walletId: string;
  readonly playerId: string;
  readonly roundId: string;
  readonly gameId: string;
  readonly kind: WagerTransactionKind;
  readonly money: Money;
  /** Id at the provider, not the internal id. */
  readonly referenceExternalTransactionId: string | undefined;
  /**
   * Of the request that created it; undefined for the opening, for rows stored before it was kept
   * and for one outside the format the column accepts.
   */
  readonly correlationId: string | undefined;
  private readonly _createdAt: Date;
  private _status: WagerTransactionStatus;
  private _referenceTransactionId: string | undefined;
  private _failureCode: FailureCode | undefined;
  private _processedAt: Date | undefined;
  private _observedBalance: Money | undefined;
  private _attempts: number;
  private _nextAttemptAt: Date | undefined;

  private constructor(state: WagerTransactionState) {
    this.id = state.id;
    this.providerId = state.providerId;
    this.externalTransactionId = state.externalTransactionId;
    this.idempotencyKey = state.idempotencyKey;
    this.payloadHash = state.payloadHash;
    this.walletId = state.walletId;
    this.playerId = state.playerId;
    this.roundId = state.roundId;
    this.gameId = state.gameId;
    this.kind = state.kind;
    this.money = state.money;
    this.referenceExternalTransactionId = state.referenceExternalTransactionId;
    this.correlationId = state.correlationId;
    // Date is mutable: every date is stored as a private copy and returned as a copy.
    this._createdAt = new Date(state.createdAt);
    this._status = state.status;
    this._referenceTransactionId = state.referenceTransactionId;
    this._failureCode = state.failureCode;
    this._processedAt = copyDate(state.processedAt);
    this._observedBalance = state.observedBalance;
    this._attempts = state.attempts;
    this._nextAttemptAt = copyDate(state.nextAttemptAt);
  }

  /** A provider transaction, born PENDING. OPENING is internal and goes through createOpening. */
  static create(props: CreateWagerTransactionProps): WagerTransaction {
    if (!Object.values(WagerTransactionKind).includes(props.kind)) {
      throw new InvalidWagerTransactionError('kind is not a known transaction kind');
    }
    if (props.kind === WagerTransactionKind.Opening) {
      throw new InvalidWagerTransactionError('OPENING is internal and cannot be submitted');
    }
    // Reserved for internal transactions: a provider using it could collide with the opening
    // transaction's (providerId, externalTransactionId) and idempotency key.
    if (props.providerId === INTERNAL_PROVIDER_ID) {
      throw new InvalidWagerTransactionError('providerId is reserved for internal transactions');
    }
    assertRequiredStrings(props);
    assertPositive(props.money);

    const reference = props.referenceExternalTransactionId;
    if (reference !== undefined && isBlank(reference)) {
      throw new InvalidWagerTransactionError('referenceExternalTransactionId must not be blank');
    }
    if (props.kind === WagerTransactionKind.Bet && reference !== undefined) {
      throw new InvalidWagerTransactionError('BET does not take a reference');
    }
    if (kindRequiresReference(props.kind) && reference === undefined) {
      throw new InvalidWagerTransactionError('REFUND and ROLLBACK require a reference');
    }
    // It could never be resolved and would wait until the retry limit.
    if (reference === props.externalTransactionId) {
      throw new InvalidWagerTransactionError('a transaction cannot reference itself');
    }

    return new WagerTransaction({
      ...props,
      correlationId: storableCorrelationId(props.correlationId),
      status: WagerTransactionStatus.Pending,
      attempts: 0,
    });
  }

  /**
   * The internal opening credit of a wallet. Born PROCESSED because it is written in the same
   * SQL transaction that creates the wallet, so it cannot fail on its own.
   */
  static createOpening(props: CreateOpeningTransactionProps): WagerTransaction {
    const state: WagerTransactionState = {
      ...WagerTransaction.openingFields(props),
      id: props.id,
      idempotencyKey: `${INTERNAL_PROVIDER_ID}:opening:${props.walletId}`,
      payloadHash: props.payloadHash,
      createdAt: props.at,
      status: WagerTransactionStatus.Processed,
      processedAt: props.at,
      observedBalance: props.money,
      attempts: 0,
    };
    assertRequiredStrings(state);
    assertPositive(props.money);
    return new WagerTransaction(state);
  }

  /**
   * The business fields of a wallet's OPENING, derived from the wallet: the ones createOpening
   * stores, and so the ones its payload hash is computed from.
   */
  static openingFields(
    wallet: Pick<CreateOpeningTransactionProps, 'walletId' | 'playerId' | 'money'>,
  ): OpeningFields {
    return {
      providerId: INTERNAL_PROVIDER_ID,
      externalTransactionId: `opening:${wallet.walletId}`,
      playerId: wallet.playerId,
      walletId: wallet.walletId,
      roundId: 'opening',
      gameId: 'opening',
      kind: WagerTransactionKind.Opening,
      money: wallet.money,
    };
  }

  /** Rebuilds persisted state. Does not revalidate: the state was valid when it was written. */
  static rehydrate(state: WagerTransactionState): WagerTransaction {
    return new WagerTransaction(state);
  }

  get createdAt(): Date {
    return new Date(this._createdAt);
  }

  get status(): WagerTransactionStatus {
    return this._status;
  }

  get referenceTransactionId(): string | undefined {
    return this._referenceTransactionId;
  }

  get failureCode(): FailureCode | undefined {
    return this._failureCode;
  }

  /** When the transaction reached a terminal status. */
  get processedAt(): Date | undefined {
    return copyDate(this._processedAt);
  }

  /** Wallet balance observed when the result was decided; replayed with the result. */
  get observedBalance(): Money | undefined {
    return this._observedBalance;
  }

  /** Reference retries already scheduled while in PENDING_REFERENCE. */
  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return copyDate(this._nextAttemptAt);
  }

  /**
   * @param referenceTransactionId internal id of the resolved reference; required exactly when
   * the transaction declares a referenceExternalTransactionId.
   */
  markProcessed(
    referenceTransactionId: string | undefined,
    observedBalance: Money,
    at: Date,
  ): void {
    this.assertNotTerminal();
    // A declared reference is always resolved before processing (otherwise the transaction
    // waits), so a missing or unexpected link is a caller bug.
    if (
      (referenceTransactionId === undefined) !==
      (this.referenceExternalTransactionId === undefined)
    ) {
      throw new InvalidWagerTransactionError(
        'referenceTransactionId must be given exactly when the transaction has a reference',
      );
    }
    if (observedBalance.currency !== this.money.currency) {
      throw new CurrencyMismatchError('observed balance must be in the transaction currency');
    }
    assertNotNegative(observedBalance);
    this._status = WagerTransactionStatus.Processed;
    this._referenceTransactionId = referenceTransactionId;
    this._observedBalance = observedBalance;
    this._processedAt = new Date(at);
    this._nextAttemptAt = undefined;
  }

  // `attempts` counts reprocessing attempts already made. The wait before the first one is not an
  // attempt, which is why the delay uses `attempts + 1` (the outbox counts failed publishes, so it
  // uses `attempts`).
  markPendingReference(now: Date): void {
    if (this._status !== WagerTransactionStatus.Pending) {
      throw new InvalidTransactionStateError(
        `a ${this._status} transaction cannot start waiting for its reference`,
      );
    }
    if (this.referenceExternalTransactionId === undefined) {
      throw new InvalidWagerTransactionError(
        'a transaction without a reference cannot wait for one',
      );
    }
    const nextAttemptAt = new Date(now.getTime() + exponentialBackoffMs(1));
    this._status = WagerTransactionStatus.PendingReference;
    this._attempts = 0;
    this._nextAttemptAt = nextAttemptAt;
  }

  scheduleReferenceRetry(now: Date): void {
    if (this._status !== WagerTransactionStatus.PendingReference) {
      throw new InvalidTransactionStateError(
        `a ${this._status} transaction has no reference retry to schedule`,
      );
    }
    const attempts = this._attempts + 1;
    const nextAttemptAt = new Date(now.getTime() + exponentialBackoffMs(attempts + 1));
    this._attempts = attempts;
    this._nextAttemptAt = nextAttemptAt;
  }

  /**
   * @param observedBalance wallet balance when the rejection was decided, if one was read. Not
   * checked against the transaction currency: a CURRENCY_MISMATCH rejection observes a balance
   * in the wallet currency.
   */
  reject(code: FailureCode, observedBalance: Money | undefined, at: Date): void {
    this.assertNotTerminal();
    if (isInfrastructureFailure(code)) {
      throw new InvalidWagerTransactionError('an infrastructure failure is recorded with fail()');
    }
    if (observedBalance !== undefined) {
      assertNotNegative(observedBalance);
    }
    this._status = WagerTransactionStatus.Rejected;
    this._failureCode = code;
    this._observedBalance = observedBalance;
    this._processedAt = new Date(at);
    this._nextAttemptAt = undefined;
  }

  fail(code: FailureCode, at: Date): void {
    this.assertNotTerminal();
    if (!isInfrastructureFailure(code)) {
      throw new InvalidWagerTransactionError('a business-rule violation is recorded with reject()');
    }
    this._status = WagerTransactionStatus.Failed;
    this._failureCode = code;
    this._processedAt = new Date(at);
    this._nextAttemptAt = undefined;
  }

  isTerminal(): boolean {
    return (
      this._status === WagerTransactionStatus.Processed ||
      this._status === WagerTransactionStatus.Rejected ||
      this._status === WagerTransactionStatus.Failed
    );
  }

  affectsBalance(): boolean {
    return this.kind !== WagerTransactionKind.Loss;
  }

  requiresReference(): boolean {
    return kindRequiresReference(this.kind);
  }

  matchesPayload(payloadHash: string): boolean {
    return this.payloadHash === payloadHash;
  }

  isReferenceRetryDue(now: Date): boolean {
    return (
      this._status === WagerTransactionStatus.PendingReference &&
      this._nextAttemptAt !== undefined &&
      this._nextAttemptAt.getTime() <= now.getTime()
    );
  }

  /** @param maxAttempts the configured reference retry limit (section 7.1). */
  hasExhaustedReferenceAttempts(maxAttempts: number): boolean {
    return this._attempts >= maxAttempts;
  }

  /** A failed reversal and a bet without balance are different situations (section 7, rule 9). */
  insufficientFundsFailureCode(): FailureCode {
    return this.kind === WagerTransactionKind.Rollback
      ? FailureCode.ReversalInsufficientFunds
      : FailureCode.InsufficientFunds;
  }

  /** @param reference the resolved referenced transaction; required for ROLLBACK only. */
  ledgerDirectionFor(reference?: WagerTransaction): LedgerDirection {
    switch (this.kind) {
      case WagerTransactionKind.Opening:
      case WagerTransactionKind.Win:
      case WagerTransactionKind.Refund:
        return LedgerDirection.Credit;
      case WagerTransactionKind.Bet:
        return LedgerDirection.Debit;
      case WagerTransactionKind.Loss:
        throw new InvalidWagerTransactionError('LOSS never touches the balance');
      case WagerTransactionKind.Rollback:
        switch (reference?.kind) {
          case WagerTransactionKind.Bet:
            return LedgerDirection.Credit;
          case WagerTransactionKind.Win:
          case WagerTransactionKind.Refund:
            return LedgerDirection.Debit;
          default:
            throw new InvalidWagerTransactionError(
              'ROLLBACK needs a BET, WIN or REFUND reference to know its direction',
            );
        }
    }
  }

  /**
   * The house account on the other side of this transaction's wallet entry. A reversal goes back
   * through the account the money left from: ROLLBACK follows its reference's kind. LOSS has none.
   */
  systemAccountFor(reference?: WagerTransaction): SystemAccount {
    switch (this.kind) {
      case WagerTransactionKind.Opening:
        return SystemAccount.Funding;
      case WagerTransactionKind.Bet:
      case WagerTransactionKind.Refund:
        return SystemAccount.Stakes;
      case WagerTransactionKind.Win:
        return SystemAccount.Payouts;
      case WagerTransactionKind.Loss:
        throw new InvalidWagerTransactionError('LOSS never touches the balance');
      case WagerTransactionKind.Rollback:
        switch (reference?.kind) {
          case WagerTransactionKind.Bet:
          case WagerTransactionKind.Refund:
            return SystemAccount.Stakes;
          case WagerTransactionKind.Win:
            return SystemAccount.Payouts;
          default:
            throw new InvalidWagerTransactionError(
              'ROLLBACK needs a BET, WIN or REFUND reference to know its account',
            );
        }
    }
  }

  private assertNotTerminal(): void {
    if (this.isTerminal()) {
      throw new InvalidTransactionStateError(`a ${this._status} transaction cannot change state`);
    }
  }
}

/**
 * The correlation id when the column would keep it, otherwise none, as a row from before the column:
 * a tracing value never fails the write of a transaction.
 */
function storableCorrelationId(correlationId: string | undefined): string | undefined {
  return isCorrelationId(correlationId) ? correlationId : undefined;
}

/** REFUND and ROLLBACK always name the transaction they reverse. */
export function kindRequiresReference(kind: WagerTransactionKind): boolean {
  return kind === WagerTransactionKind.Refund || kind === WagerTransactionKind.Rollback;
}

function assertRequiredStrings(
  props: Pick<CreateWagerTransactionProps, (typeof REQUIRED_STRINGS)[number]>,
): void {
  for (const field of REQUIRED_STRINGS) {
    const value: unknown = props[field];
    if (isBlank(value)) {
      throw new InvalidWagerTransactionError(`${field} must not be blank`);
    }
  }
}

function copyDate(value: Date | undefined): Date | undefined {
  return value === undefined ? undefined : new Date(value);
}

function assertNotNegative(balance: Money): void {
  if (balance.isNegative()) {
    throw new InvalidWagerTransactionError('observed balance must not be negative');
  }
}

function assertPositive(money: Money): void {
  if (!money.isPositive()) {
    throw new InvalidWagerTransactionError('money must be greater than zero');
  }
}
