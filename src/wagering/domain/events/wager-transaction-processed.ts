import { InvalidTransactionStateError } from '../../../shared/errors.ts';
import { type EventContext, IntegrationEvent } from '../../../shared/integration-event.ts';
import type { MoneyProps } from '../../../shared/money.ts';
import type { WagerTransaction } from '../wager-transaction.ts';
import type { WagerTransactionKind } from '../wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../wager-transaction-status.ts';

// Each event spells out its full data type, so every versioned contract can evolve on its own.
export interface WagerTransactionProcessedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  /** Wallet balance observed when the transaction was applied. */
  balance: MoneyProps;
  /** Internal id of the referenced transaction; omitted when there is none. */
  referenceTransactionId?: string;
  processedAt: string;
}

/** Any applied transaction, including LOSS. */
export class WagerTransactionProcessed extends IntegrationEvent<WagerTransactionProcessedData> {
  readonly eventType = 'WagerTransactionProcessed';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionProcessed {
    const { observedBalance, processedAt, referenceTransactionId } = tx;
    if (
      tx.status !== WagerTransactionStatus.Processed ||
      observedBalance === undefined ||
      processedAt === undefined
    ) {
      throw new InvalidTransactionStateError(
        'WagerTransactionProcessed needs a PROCESSED transaction',
      );
    }
    return new WagerTransactionProcessed({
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
        balance: observedBalance.toJSON(),
        ...(referenceTransactionId === undefined ? {} : { referenceTransactionId }),
        processedAt: processedAt.toISOString(),
      },
    });
  }
}
