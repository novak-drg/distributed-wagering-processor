import { isBlank } from '../../shared/blank.ts';
import { InvalidLedgerEntryError } from '../../shared/errors.ts';
import type { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';

/** Persisted shape of a ledger entry. */
export interface LedgerEntryState {
  id: string;
  walletId: string;
  transactionId: string;
  direction: LedgerDirection;
  money: Money;
  balanceBefore: Money;
  balanceAfter: Money;
  /** Wallet version right after this entry was applied. */
  walletVersion: number;
  createdAt: Date;
}

/** Same fields as the persisted state: `create` validates them, `rehydrate` does not. */
export type CreateLedgerEntryProps = LedgerEntryState;

/** Immutable record of one balance change: no setters, no transitions. */
export class WalletLedgerEntry {
  readonly id: string;
  readonly walletId: string;
  readonly transactionId: string;
  readonly direction: LedgerDirection;
  readonly money: Money;
  readonly balanceBefore: Money;
  readonly balanceAfter: Money;
  readonly walletVersion: number;
  private readonly _createdAt: Date;

  private constructor(state: LedgerEntryState) {
    this.id = state.id;
    this.walletId = state.walletId;
    this.transactionId = state.transactionId;
    this.direction = state.direction;
    this.money = state.money;
    this.balanceBefore = state.balanceBefore;
    this.balanceAfter = state.balanceAfter;
    this.walletVersion = state.walletVersion;
    // Date is mutable: the entry keeps its own copy so it stays immutable.
    this._createdAt = new Date(state.createdAt);
    Object.freeze(this);
  }

  static create(props: CreateLedgerEntryProps): WalletLedgerEntry {
    const entry = new WalletLedgerEntry(props);
    if (isBlank(entry.id) || isBlank(entry.walletId) || isBlank(entry.transactionId)) {
      throw new InvalidLedgerEntryError('id, walletId and transactionId must not be blank');
    }
    if (!entry.money.isPositive()) {
      throw new InvalidLedgerEntryError('money must be positive');
    }
    // Checked before any arithmetic, so a CurrencyMismatchError cannot escape this factory.
    if (!entry.hasSingleCurrency()) {
      throw new InvalidLedgerEntryError('money and both balances must share one currency');
    }
    if (entry.balanceBefore.isNegative() || entry.balanceAfter.isNegative()) {
      throw new InvalidLedgerEntryError('balances must not be negative');
    }
    if (!Number.isSafeInteger(entry.walletVersion) || entry.walletVersion < 1) {
      throw new InvalidLedgerEntryError('walletVersion must be an integer of at least 1');
    }
    if (!entry.isBalanced()) {
      throw new InvalidLedgerEntryError('balanceAfter must equal balanceBefore moved by money');
    }
    return entry;
  }

  /** Rebuilds a persisted entry. Trusts the stored state and does not validate it (section 6.0). */
  static rehydrate(state: LedgerEntryState): WalletLedgerEntry {
    return new WalletLedgerEntry(state);
  }

  get createdAt(): Date {
    return new Date(this._createdAt);
  }

  /** CREDIT: balanceBefore + money = balanceAfter. DEBIT: balanceBefore - money = balanceAfter. */
  isBalanced(): boolean {
    if (!this.hasSingleCurrency()) {
      return false;
    }
    // The same equations, written as the difference of the two balances: with non-negative
    // balances that difference cannot leave Money's range, while balanceBefore + money can.
    const change = this.balanceAfter.subtract(this.balanceBefore);
    if (this.direction === LedgerDirection.Credit) {
      return change.equals(this.money);
    }
    if (this.direction === LedgerDirection.Debit) {
      return change.negate().equals(this.money);
    }
    return false;
  }

  private hasSingleCurrency(): boolean {
    const { currency } = this.money;
    return this.balanceBefore.currency === currency && this.balanceAfter.currency === currency;
  }
}
