import { amountColumn, moneyFromColumns } from '../../../database/money-columns.ts';
import { storableTextColumn } from '../../../database/storable-text.ts';
import type { Money } from '../../../shared/money.ts';
import { FailureCode } from '../../domain/failure-code.ts';
import { WagerTransaction } from '../../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../../domain/wager-transaction-status.ts';
import type { WagerTransactionRow } from './wager-transaction.record.ts';

const KINDS = Object.values(WagerTransactionKind);
const STATUSES = Object.values(WagerTransactionStatus);
const FAILURE_CODES = Object.values(FailureCode);

/**
 * Rebuilds the domain transaction from its row through `rehydrate` (section 6.0): no revalidation.
 * A `kind`, `status` or `failureCode` outside the domain enums means corrupted data and throws.
 */
export function wagerTransactionFromRow(row: WagerTransactionRow): WagerTransaction {
  return WagerTransaction.rehydrate({
    id: row.id,
    providerId: row.providerId,
    externalTransactionId: row.externalTransactionId,
    idempotencyKey: row.idempotencyKey,
    payloadHash: row.payloadHash,
    walletId: row.walletId,
    playerId: row.playerId,
    roundId: row.roundId,
    gameId: row.gameId,
    kind: knownValue(KINDS, row.kind, 'kind', row.id),
    money: moneyFromColumns(row.amount, row.currency),
    referenceExternalTransactionId: row.referenceExternalTransactionId ?? undefined,
    correlationId: row.correlationId ?? undefined,
    createdAt: row.createdAt,
    status: knownValue(STATUSES, row.status, 'status', row.id),
    referenceTransactionId: row.referenceTransactionId ?? undefined,
    failureCode:
      row.failureCode === null
        ? undefined
        : knownValue(FAILURE_CODES, row.failureCode, 'failure_code', row.id),
    processedAt: row.processedAt ?? undefined,
    observedBalance: observedBalanceFromRow(row),
    attempts: row.attempts,
    nextAttemptAt: row.nextAttemptAt ?? undefined,
  });
}

/**
 * The row of a transaction. The provider's texts come from outside: one the columns would not
 * keep unchanged fails here, before any SQL.
 */
export function wagerTransactionToRow(transaction: WagerTransaction): WagerTransactionRow {
  const observedBalance = transaction.observedBalance;
  const reference = transaction.referenceExternalTransactionId;
  return {
    id: transaction.id,
    providerId: storableTextColumn(transaction.providerId, 'wager_transactions.provider_id'),
    externalTransactionId: storableTextColumn(
      transaction.externalTransactionId,
      'wager_transactions.external_transaction_id',
    ),
    idempotencyKey: storableTextColumn(
      transaction.idempotencyKey,
      'wager_transactions.idempotency_key',
    ),
    payloadHash: transaction.payloadHash,
    walletId: transaction.walletId,
    playerId: storableTextColumn(transaction.playerId, 'wager_transactions.player_id'),
    roundId: storableTextColumn(transaction.roundId, 'wager_transactions.round_id'),
    gameId: storableTextColumn(transaction.gameId, 'wager_transactions.game_id'),
    kind: transaction.kind,
    amount: amountColumn(transaction.money),
    currency: transaction.money.currency,
    referenceExternalTransactionId:
      reference === undefined
        ? null
        : storableTextColumn(reference, 'wager_transactions.reference_external_transaction_id'),
    status: transaction.status,
    referenceTransactionId: transaction.referenceTransactionId ?? null,
    failureCode: transaction.failureCode ?? null,
    // Its own currency column: a CURRENCY_MISMATCH rejection observes the wallet currency.
    observedBalanceAmount: observedBalance === undefined ? null : amountColumn(observedBalance),
    observedBalanceCurrency: observedBalance?.currency ?? null,
    attempts: transaction.attempts,
    nextAttemptAt: transaction.nextAttemptAt ?? null,
    createdAt: transaction.createdAt,
    processedAt: transaction.processedAt ?? null,
    correlationId: transaction.correlationId ?? null,
  };
}

function observedBalanceFromRow(row: WagerTransactionRow): Money | undefined {
  const { observedBalanceAmount: amount, observedBalanceCurrency: currency } = row;
  if (amount === null && currency === null) {
    return undefined;
  }
  if (amount === null || currency === null) {
    throw new Error(`wager transaction ${row.id} has half of an observed balance`);
  }
  return moneyFromColumns(amount, currency);
}

function knownValue<T extends string>(
  values: readonly T[],
  value: string,
  column: string,
  rowId: string,
): T {
  if (!isOneOf(values, value)) {
    throw new Error(
      `wager transaction ${rowId} has an unknown ${column}: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

function isOneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}
