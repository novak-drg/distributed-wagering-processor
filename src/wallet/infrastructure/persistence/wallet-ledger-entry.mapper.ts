import { amountColumn, moneyFromColumns } from '../../../database/money-columns.ts';
import { LedgerDirection } from '../../domain/ledger-direction.ts';
import { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import type { WalletLedgerEntryRow } from './wallet-ledger-entry.record.ts';

const DIRECTIONS: ReadonlyMap<string, LedgerDirection> = new Map(
  Object.values(LedgerDirection).map((direction) => [direction, direction]),
);

function directionFromColumn(value: string): LedgerDirection {
  const direction = DIRECTIONS.get(value);
  if (direction === undefined) {
    // Corrupted data must fail loudly instead of becoming a wrong entry.
    throw new Error('wallet_ledger_entries.direction holds an unknown value');
  }
  return direction;
}

/** Rebuilds the domain entry from its row through `rehydrate` (section 6.0): no revalidation. */
export function ledgerEntryFromRow(row: WalletLedgerEntryRow): WalletLedgerEntry {
  return WalletLedgerEntry.rehydrate({
    id: row.id,
    walletId: row.walletId,
    transactionId: row.transactionId,
    direction: directionFromColumn(row.direction),
    money: moneyFromColumns(row.amount, row.currency),
    balanceBefore: moneyFromColumns(row.balanceBefore, row.currency),
    balanceAfter: moneyFromColumns(row.balanceAfter, row.currency),
    walletVersion: row.walletVersion,
    createdAt: row.createdAt,
  });
}

export function ledgerEntryToRow(entry: WalletLedgerEntry): WalletLedgerEntryRow {
  const { currency } = entry.money;
  // The three amounts share one currency column; a mixed entry cannot be stored without loss.
  if (entry.balanceBefore.currency !== currency || entry.balanceAfter.currency !== currency) {
    throw new Error('ledger entry amounts do not share one currency');
  }
  return {
    id: entry.id,
    walletId: entry.walletId,
    transactionId: entry.transactionId,
    direction: entry.direction,
    amount: amountColumn(entry.money),
    currency,
    balanceBefore: amountColumn(entry.balanceBefore),
    balanceAfter: amountColumn(entry.balanceAfter),
    walletVersion: entry.walletVersion,
    createdAt: entry.createdAt,
  };
}
