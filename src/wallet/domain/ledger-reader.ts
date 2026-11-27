import type { Money } from '../../shared/money.ts';
import type { WalletLedgerEntry } from './wallet-ledger-entry.ts';

export interface LedgerPage {
  afterWalletVersion?: number;
  limit: number;
}

export interface LedgerSummary {
  entryCount: number;
  totalCredits: Money;
  totalDebits: Money;
  /** Entries of the wallet whose house counterpart is missing or does not cancel them. */
  unbalancedEntries: number;
}

export interface LedgerReader {
  /** Ascending by walletVersion, strictly after `afterWalletVersion`. */
  listEntries(walletId: string, page: LedgerPage): Promise<WalletLedgerEntry[]>;
  /** Every field of the summary from one statement, so they all come from one snapshot. */
  summarize(walletId: string, currency: string): Promise<LedgerSummary>;
}

export const LEDGER_READER = Symbol('LedgerReader');
