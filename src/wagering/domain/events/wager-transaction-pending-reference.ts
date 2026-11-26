import { InvalidTransactionStateError } from '../../../shared/errors.ts';
import { type EventContext, IntegrationEvent } from '../../../shared/integration-event.ts';
import type { MoneyProps } from '../../../shared/money.ts';
import type { WagerTransaction } from '../wager-transaction.ts';
import type { WagerTransactionKind } from '../wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../wager-transaction-status.ts';

export interface WagerTransactionPendingReferenceData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  /** Id at the provider of the transaction being waited for. */
  referenceExternalTransactionId: string;
  nextAttemptAt: string;
}

/** A transaction whose reference is missing or unresolved; it will be retried. */
export class WagerTransactionPendingReference extends IntegrationEvent<WagerTransactionPendingReferenceData> {
  readonly eventType = 'WagerTransactionPendingReference';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionPendingReference {
    const { referenceExternalTransactionId, nextAttemptAt } = tx;
    if (
      tx.status !== WagerTransactionStatus.PendingReference ||
      referenceExternalTransactionId === undefined ||
      nextAttemptAt === undefined
    ) {
      throw new InvalidTransactionStateError(
        'WagerTransactionPendingReference needs a PENDING_REFERENCE transaction',
      );
    }
    return new WagerTransactionPendingReference({
      ...ctx,
      aggregateId: tx.id,
      data: {
        transactionId: tx.id,
        providerId: tx.providerId,
        externalTransactionId: tx.externalTransactionId,
        walletId: tx.walletId,
        playerId: tx.playerId,
        roundId: tx.roundId,
        gameId: tx.gameId,
        kind: tx.kind,
        money: tx.money.toJSON(),
        referenceExternalTransactionId,
        nextAttemptAt: nextAttemptAt.toISOString(),
      },
    });
  }
}
