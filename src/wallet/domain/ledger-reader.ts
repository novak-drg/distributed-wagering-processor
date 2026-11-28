import type { Money } from '../../shared/money.ts';
import type { MoneySum } from '../../shared/money-sum.ts';
import type { WalletLedgerEntry } from './wallet-ledger-entry.ts';

export interface LedgerPage {
  afterWalletVersion?: number;
  limit: number;
}

export interface LedgerSummary {
  entryCount: number;
  /** Sums, not balances: the entries of a wallet may add up beyond the range of Money. */
  totalCredits: MoneySum;
  totalDebits: MoneySum;
  /** Entries of the wallet whose house counterpart is missing or does not cancel them. */
  unbalancedEntries: number;
}

/** The stored balance of a wallet and the summary of its ledger, as of one instant. */
export interface BalanceAndSummary {
  walletId: string;
  storedBalance: Money;
  summary: LedgerSummary;
}

export interface LedgerReader {
  /** Ascending by walletVersion, strictly after `afterWalletVersion`. */
  listEntries(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]>;
  /** Every field of the summary from one statement, so they all come from one snapshot. */
  summarize(walletId: string, currency: string): Promise<LedgerSummary>;
  /**
   * The wallet row and the summary of its ledger from one statement, so both come from one
   * snapshot, without locking the wallet. Undefined when the wallet does not exist.
   */
  balanceAndSummary(walletId: string): Promise<BalanceAndSummary | undefined>;
}

export const LEDGER_READER = Symbol('LedgerReader');
