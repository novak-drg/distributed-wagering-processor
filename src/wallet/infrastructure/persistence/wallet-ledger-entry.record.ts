import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/** Row of `wallet_ledger_entries`. `amount` and both balances share the `currency` column. */
export const WalletLedgerEntryRecord = defineEntity({
  name: 'WalletLedgerEntryRecord',
  tableName: 'wallet_ledger_entries',
  properties: {
    id: p.uuid().primary(),
    walletId: p.uuid().fieldName('wallet_id'),
    transactionId: p.uuid().fieldName('transaction_id'),
    // DEBIT or CREDIT; the mapper turns it into LedgerDirection.
    direction: p.string().length(6),
    amount: p.decimal('string').precision(19).scale(2),
    currency: p.string().length(3),
    balanceBefore: p.decimal('string').precision(19).scale(2).fieldName('balance_before'),
    balanceAfter: p.decimal('string').precision(19).scale(2).fieldName('balance_after'),
    walletVersion: p.integer().fieldName('wallet_version'),
    createdAt: p.datetime(3).fieldName('created_at'),
  },
});

export type WalletLedgerEntryRow = InferEntity<typeof WalletLedgerEntryRecord>;
