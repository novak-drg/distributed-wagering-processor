import { isBlank } from '../../shared/blank.ts';
import {
  BalanceLimitExceededError,
  CurrencyMismatchError,
  InsufficientFundsError,
  InvalidWalletError,
} from '../../shared/errors.ts';
import { Money } from '../../shared/money.ts';
import { LedgerDirection } from './ledger-direction.ts';
import { WalletLedgerEntry } from './wallet-ledger-entry.ts';

/** Persisted shape of a wallet. */
export interface WalletState {
  id: string;
  playerId: string;
  currency: string;
  balance: Money;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface OpenWalletProps {
  id: string;
  playerId: string;
  initialBalance: Money;
  at: Date;
  /** Required when the initial balance is positive: the internal OPENING transaction. */
  openingTransactionId?: string;
  /** Required when the initial balance is positive: the opening CREDIT entry. */
  openingEntryId?: string;
}

export interface OpenedWallet {
  wallet: Wallet;
  /** Present only when the initial balance is positive. */
  openingEntry?: WalletLedgerEntry;
}

export interface WalletMovementProps {
  money: Money;
  transactionId: string;
  entryId: string;
  at: Date;
}

export class Wallet {
  private readonly _createdAt: Date;
  private _updatedAt: Date;

  private constructor(
    public readonly id: string,
    public readonly playerId: string,
    public readonly currency: string,
    private _balance: Money,
    private _version: number,
    createdAt: Date,
    updatedAt: Date,
  ) {
    // Date is mutable: keep private copies so nobody outside can change this wallet through one.
    this._createdAt = new Date(createdAt);
    this._updatedAt = new Date(updatedAt);
  }

  static open(props: OpenWalletProps): OpenedWallet {
    const { id, playerId, initialBalance, at, openingTransactionId, openingEntryId } = props;
    if (isBlank(id) || isBlank(playerId)) {
      throw new InvalidWalletError('id and playerId must not be blank');
    }
    if (initialBalance.isNegative()) {
      throw new InvalidWalletError('initial balance must not be negative');
    }
    const wallet = new Wallet(id, playerId, initialBalance.currency, initialBalance, 1, at, at);
    if (initialBalance.isZero()) {
      return { wallet };
    }
    if (
      openingTransactionId === undefined ||
      isBlank(openingTransactionId) ||
      openingEntryId === undefined ||
      isBlank(openingEntryId)
    ) {
      throw new InvalidWalletError(
        'a positive initial balance needs an opening transaction id and entry id',
      );
    }
    // Section 9 answers version 1 right after opening with a balance, so the opening credit is
    // part of the creation and does not bump the version.
    const openingEntry = WalletLedgerEntry.create({
      id: openingEntryId,
      walletId: id,
      transactionId: openingTransactionId,
      direction: LedgerDirection.Credit,
      money: initialBalance,
      balanceBefore: Money.zero(initialBalance.currency),
      balanceAfter: initialBalance,
      walletVersion: 1,
      createdAt: at,
    });
    return { wallet, openingEntry };
  }

  /** Rebuilds a persisted wallet. Trusts the stored state and does not validate it (section 6.0). */
  static rehydrate(state: WalletState): Wallet {
    return new Wallet(
      state.id,
      state.playerId,
      state.currency,
      state.balance,
      state.version,
      state.createdAt,
      state.updatedAt,
    );
  }

  get balance(): Money {
    return this._balance;
  }

  get version(): number {
    return this._version;
  }

  get createdAt(): Date {
    return new Date(this._createdAt);
  }

  get updatedAt(): Date {
    return new Date(this._updatedAt);
  }

  debit(movement: WalletMovementProps): WalletLedgerEntry {
    this.assertMovementAmount(movement.money);
    if (this._balance.isLessThan(movement.money)) {
      throw new InsufficientFundsError('balance is lower than the debit amount');
    }
    return this.apply(LedgerDirection.Debit, this._balance.subtract(movement.money), movement);
  }

  /** Throws BalanceLimitExceededError, leaving the wallet unchanged, past the Money maximum. */
  credit(movement: WalletMovementProps): WalletLedgerEntry {
    this.assertMovementAmount(movement.money);
    if (Money.max(this.currency).subtract(this._balance).isLessThan(movement.money)) {
      throw new BalanceLimitExceededError('balance would exceed the largest supported amount');
    }
    return this.apply(LedgerDirection.Credit, this._balance.add(movement.money), movement);
  }

  private apply(
    direction: LedgerDirection,
    balanceAfter: Money,
    movement: WalletMovementProps,
  ): WalletLedgerEntry {
    const walletVersion = this._version + 1;
    // Built before any state change, so an invalid entry leaves the wallet untouched.
    const entry = WalletLedgerEntry.create({
      id: movement.entryId,
      walletId: this.id,
      transactionId: movement.transactionId,
      direction,
      money: movement.money,
      balanceBefore: this._balance,
      balanceAfter,
      walletVersion,
      createdAt: movement.at,
    });
    this._balance = balanceAfter;
    this._version = walletVersion;
    this._updatedAt = new Date(movement.at);
    return entry;
  }

  private assertMovementAmount(money: Money): void {
    this.assertSameCurrency(money);
    if (!money.isPositive()) {
      throw new InvalidWalletError('movement amount must be positive');
    }
  }

  private assertSameCurrency(money: Money): void {
    if (money.currency !== this.currency) {
      throw new CurrencyMismatchError('operation currency differs from the wallet currency');
    }
  }
}
