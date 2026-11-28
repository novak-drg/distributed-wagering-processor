import { defineEntity, type InferEntity, p } from '@mikro-orm/core';

/**
 * Row of `wager_transactions`. `kind` and `status` stay plain strings here; the mapper turns them
 * into the domain enums. Nullable columns are read back as `null`.
 */
export const WagerTransactionRecord = defineEntity({
  name: 'WagerTransactionRecord',
  tableName: 'wager_transactions',
  properties: {
    id: p.uuid().primary(),
    providerId: p.string().length(100).fieldName('provider_id'),
    externalTransactionId: p.string().length(100).fieldName('external_transaction_id'),
    idempotencyKey: p.string().length(255).fieldName('idempotency_key'),
    payloadHash: p.string().length(64).fieldName('payload_hash'),
    walletId: p.uuid().fieldName('wallet_id'),
    playerId: p.string().length(100).fieldName('player_id'),
    roundId: p.string().length(100).fieldName('round_id'),
    gameId: p.string().length(100).fieldName('game_id'),
    kind: p.string().length(20),
    amount: p.decimal('string').precision(19).scale(2),
    currency: p.string().length(3),
    referenceExternalTransactionId: p
      .string()
      .length(100)
      .fieldName('reference_external_transaction_id')
      .strictNullable(),
    status: p.string().length(20),
    referenceTransactionId: p.uuid().fieldName('reference_transaction_id').strictNullable(),
    failureCode: p.string().length(50).fieldName('failure_code').strictNullable(),
    observedBalanceAmount: p
      .decimal('string')
      .precision(19)
      .scale(2)
      .fieldName('observed_balance_amount')
      .strictNullable(),
    observedBalanceCurrency: p
      .string()
      .length(3)
      .fieldName('observed_balance_currency')
      .strictNullable(),
    attempts: p.integer(),
    nextAttemptAt: p.datetime(3).fieldName('next_attempt_at').strictNullable(),
    createdAt: p.datetime(3).fieldName('created_at'),
    processedAt: p.datetime(3).fieldName('processed_at').strictNullable(),
    correlationId: p.text().fieldName('correlation_id').strictNullable(),
  },
});

export type WagerTransactionRow = InferEntity<typeof WagerTransactionRecord>;
