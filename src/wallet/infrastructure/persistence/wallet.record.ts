import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/** Row of `wallets`. Plain scalars only: the domain Wallet is built from it by the mapper. */
export const WalletRecord = defineEntity({
  name: 'WalletRecord',
  tableName: 'wallets',
  properties: {
    id: p.uuid().primary(),
    playerId: p.string().length(100).fieldName('player_id'),
    currency: p.string().length(3),
    // numeric(19,2) travels as a decimal string, never as a JS number.
    balance: p.decimal('string').precision(19).scale(2),
    version: p.integer(),
    createdAt: p.datetime(3).fieldName('created_at'),
    updatedAt: p.datetime(3).fieldName('updated_at'),
  },
});

export type WalletRow = InferEntity<typeof WalletRecord>;
