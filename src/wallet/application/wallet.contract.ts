import type { Money } from '../../shared/money.ts';
import type { MoneySum } from '../../shared/money-sum.ts';
import type { Wallet } from '../domain/wallet.ts';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry.ts';

export interface OpenWalletCommand {
  playerId: string;
  initialBalance: Money;
}

export type OpenWalletOutcome = { type: 'OPENED'; wallet: Wallet } | { type: 'ALREADY_EXISTS' };

export interface OpenWallet {
  execute(
    command: OpenWalletCommand,
    context: { correlationId: string },
  ): Promise<OpenWalletOutcome>;
}

export interface LedgerPageRequest {
  afterWalletVersion?: number;
  limit: number;
}

export type LedgerPageOutcome =
  | { type: 'WALLET_NOT_FOUND' }
  | { type: 'PAGE'; walletId: string; entries: WalletLedgerEntry[]; hasMore: boolean };

export interface WalletQueries {
  byId(walletId: string): Promise<Wallet | undefined>;
  ledger(walletId: string, page: LedgerPageRequest): Promise<LedgerPageOutcome>;
}

export interface ReconciliationReport {
  walletId: string;
  storedBalance: Money;
  /**
   * Credits minus debits of the ledger. A sum, not a balance: on a divergent wallet it may be
   * negative or beyond the range of Money.
   */
  calculatedBalance: MoneySum;
  /** Stored minus calculated; may be negative, and beyond the range of Money as well. */
  difference: MoneySum;
  /** Zero difference and zero unbalanced entries. */
  consistent: boolean;
  checkedEntries: number;
  /** Entries whose house counterpart is missing or does not cancel them. */
  unbalancedEntries: number;
}

export type ReconcileWalletOutcome =
  | { type: 'WALLET_NOT_FOUND' }
  | { type: 'RECONCILED'; report: ReconciliationReport };

export interface ReconcileWallet {
  execute(walletId: string): Promise<ReconcileWalletOutcome>;
}

export const OPEN_WALLET = Symbol('OpenWallet');
export const WALLET_QUERIES = Symbol('WalletQueries');
export const RECONCILE_WALLET = Symbol('ReconcileWallet');
