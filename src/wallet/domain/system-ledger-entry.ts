import { InvalidLedgerEntryError } from '../../shared/errors.ts';
import type { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';
import { SystemAccount } from './system-account.ts';
import type { WalletLedgerEntry } from './wallet-ledger-entry.ts';

const ACCOUNTS: readonly string[] = Object.values(SystemAccount);

interface SystemLedgerEntryState {
  walletEntryId: string;
  transactionId: string;
  account: SystemAccount;
  direction: LedgerDirection;
  money: Money;
  createdAt: Date;
}

/** The house side of one wallet entry: the same money and transaction, the opposite direction. */
export class SystemLedgerEntry {
  readonly walletEntryId: string;
  readonly transactionId: string;
  readonly account: SystemAccount;
  readonly direction: LedgerDirection;
  readonly money: Money;
  private readonly _createdAt: Date;

  private constructor(state: SystemLedgerEntryState) {
    this.walletEntryId = state.walletEntryId;
    this.transactionId = state.transactionId;
    this.account = state.account;
    this.direction = state.direction;
    this.money = state.money;
    // Date is mutable: the entry keeps its own copy so it stays immutable.
    this._createdAt = new Date(state.createdAt);
    Object.freeze(this);
  }

  /** The counterpart of `entry` on `account`; an account outside SystemAccount is refused. */
  static counterpartOf(entry: WalletLedgerEntry, account: SystemAccount): SystemLedgerEntry {
    if (!ACCOUNTS.includes(account)) {
      throw new InvalidLedgerEntryError('account is not a known system account');
    }
    return new SystemLedgerEntry({
      walletEntryId: entry.id,
      transactionId: entry.transactionId,
      account,
      direction: oppositeOf(entry.direction),
      money: entry.money,
      createdAt: entry.createdAt,
    });
  }

  get createdAt(): Date {
    return new Date(this._createdAt);
  }

  /** True when this entry cancels `entry`: same entry, transaction and money, opposite direction. */
  isCounterpartOf(entry: WalletLedgerEntry): boolean {
    return (
      this.walletEntryId === entry.id &&
      this.transactionId === entry.transactionId &&
      this.money.equals(entry.money) &&
      isOpposite(this.direction, entry.direction)
    );
  }
}

function oppositeOf(direction: LedgerDirection): LedgerDirection {
  if (direction === LedgerDirection.Credit) {
    return LedgerDirection.Debit;
  }
  if (direction === LedgerDirection.Debit) {
    return LedgerDirection.Credit;
  }
  throw new InvalidLedgerEntryError('the entry direction is neither DEBIT nor CREDIT');
}

function isOpposite(a: LedgerDirection, b: LedgerDirection): boolean {
  return (
    (a === LedgerDirection.Credit && b === LedgerDirection.Debit) ||
    (a === LedgerDirection.Debit && b === LedgerDirection.Credit)
  );
}
