import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/** Row of `system_ledger_entries`: the house side of one wallet entry. */
export const SystemLedgerEntryRecord = defineEntity({
  name: 'SystemLedgerEntryRecord',
  tableName: 'system_ledger_entries',
  properties: {
    walletEntryId: p.uuid().primary().fieldName('wallet_entry_id'),
    transactionId: p.uuid().fieldName('transaction_id'),
    // FUNDING, STAKES or PAYOUTS.
    account: p.string().length(20),
    // DEBIT or CREDIT.
    direction: p.string().length(6),
    amount: p.decimal('string').precision(19).scale(2),
    currency: p.string().length(3),
    createdAt: p.datetime(3).fieldName('created_at'),
  },
});

export type SystemLedgerEntryRow = InferEntity<typeof SystemLedgerEntryRecord>;
