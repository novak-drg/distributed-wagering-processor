import type { Money } from '../../shared/money.ts';
import type { WagerTransaction } from '../domain/wager-transaction.ts';
import type { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';

export interface SubmitWagerTransactionCommand {
  idempotencyKey: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
}

export interface InboxDelivery {
  consumerName: string;
  messageId: string;
}

export interface ApplyContext {
  correlationId: string;
  /** What caused this run, e.g. the SQS messageId; becomes the events' causationId. */
  causationId?: string;
  /** Queue entry only: the inbox row is written first, in the same SQL transaction. */
  inbox?: InboxDelivery;
}

export type ApplyWagerTransactionOutcome =
  | { type: 'RESULT'; transaction: WagerTransaction; idempotentReplay: boolean }
  | { type: 'IDEMPOTENCY_CONFLICT' }
  | { type: 'EXTERNAL_TRANSACTION_CONFLICT' }
  | { type: 'WALLET_NOT_FOUND' }
  | { type: 'DUPLICATE_DELIVERY' }
  /** Queue entry only: this messageId was already received with a different payload. */
  | { type: 'MESSAGE_ID_CONFLICT' };

export interface ApplyWagerTransaction {
  execute(
    command: SubmitWagerTransactionCommand,
    context: ApplyContext,
  ): Promise<ApplyWagerTransactionOutcome>;
}

export const APPLY_WAGER_TRANSACTION = Symbol('ApplyWagerTransaction');
