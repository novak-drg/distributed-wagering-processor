import { amountColumn, moneyFromColumns } from '../../../database/money-columns.ts';
import { storableTextColumn } from '../../../database/storable-text.ts';
import { Wallet } from '../../domain/wallet.ts';
import type { WalletRow } from './wallet.record.ts';

/** Rebuilds the domain wallet from its row through `rehydrate` (section 6.0): no revalidation. */
export function walletFromRow(row: WalletRow): Wallet {
  return Wallet.rehydrate({
    id: row.id,
    playerId: row.playerId,
    currency: row.currency,
    balance: moneyFromColumns(row.balance, row.currency),
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function walletToRow(wallet: Wallet): WalletRow {
  // One currency column holds both the wallet currency and the balance currency.
  if (wallet.balance.currency !== wallet.currency) {
    throw new Error('wallet balance currency differs from the wallet currency');
  }
  return {
    id: wallet.id,
    // Comes from outside: a text the column would not keep unchanged fails here, before any SQL.
    playerId: storableTextColumn(wallet.playerId, 'wallets.player_id'),
    currency: wallet.currency,
    balance: amountColumn(wallet.balance),
    version: wallet.version,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
  };
}
