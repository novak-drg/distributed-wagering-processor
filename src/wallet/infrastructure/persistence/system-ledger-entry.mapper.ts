import { amountColumn } from '../../../database/money-columns.ts';
import type { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import type { SystemLedgerEntryRow } from './system-ledger-entry.record.ts';

/** Write-only: the house side is read back as totals, never as entries. */
export function systemLedgerEntryToRow(entry: SystemLedgerEntry): SystemLedgerEntryRow {
  return {
    walletEntryId: entry.walletEntryId,
    transactionId: entry.transactionId,
    account: entry.account,
    direction: entry.direction,
    amount: amountColumn(entry.money),
    currency: entry.money.currency,
    createdAt: entry.createdAt,
  };
}
