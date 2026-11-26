import { InvalidTransactionStateError } from '../../../shared/errors.ts';
import { type EventContext, IntegrationEvent } from '../../../shared/integration-event.ts';
import type { MoneyProps } from '../../../shared/money.ts';
import type { FailureCode } from '../failure-code.ts';
import type { WagerTransaction } from '../wager-transaction.ts';
import type { WagerTransactionKind } from '../wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../wager-transaction-status.ts';

export interface WagerTransactionRejectedData {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  walletId: string;
  playerId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  failureCode: FailureCode;
  /** Wallet balance observed when the rejection was decided; omitted when none was read. */
  balance?: MoneyProps;
  rejectedAt: string;
}

export class WagerTransactionRejected extends IntegrationEvent<WagerTransactionRejectedData> {
  readonly eventType = 'WagerTransactionRejected';
  readonly version = 1;

  static from(tx: WagerTransaction, ctx: EventContext): WagerTransactionRejected {
    const { failureCode, observedBalance, processedAt } = tx;
    if (
      tx.status !== WagerTransactionStatus.Rejected ||
      failureCode === undefined ||
      processedAt === undefined
    ) {
      throw new InvalidTransactionStateError(
        'WagerTransactionRejected needs a REJECTED transaction',
      );
    }
    return new WagerTransactionRejected({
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
        failureCode,
        ...(observedBalance === undefined ? {} : { balance: observedBalance.toJSON() }),
        rejectedAt: processedAt.toISOString(),
      },
    });
  }
}
