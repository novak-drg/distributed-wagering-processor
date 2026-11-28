import { errorResult } from '../../http/error-body.ts';
import type { HttpResult } from '../../http/http-result.ts';
import type { MoneyProps } from '../../shared/money.ts';
import type { ApplyWagerTransactionOutcome } from '../application/apply-wager-transaction.contract.ts';
import type { FailureCode } from '../domain/failure-code.ts';
import type { WagerTransaction } from '../domain/wager-transaction.ts';
import type { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import { WagerTransactionStatus } from '../domain/wager-transaction-status.ts';

/** Answer to POST /wagering/transactions, new or replayed. */
export interface WagerTransactionResultBody {
  transactionId: string;
  status: WagerTransactionStatus;
  failureCode?: FailureCode;
  /** The balance observed when the result was decided; absent when none was. */
  balance?: MoneyProps;
  idempotentReplay: boolean;
}

/** A transaction as the GET endpoints show it. Absent fields are omitted, never null. */
export interface WagerTransactionView {
  transactionId: string;
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: MoneyProps;
  referenceExternalTransactionId?: string;
  referenceTransactionId?: string;
  status: WagerTransactionStatus;
  failureCode?: FailureCode;
  balance?: MoneyProps;
  attempts: number;
  nextAttemptAt?: string;
  createdAt: string;
  processedAt?: string;
}

/**
 * HTTP status of a transaction result. 4xx: the outcome is decided and resending the same request
 * changes nothing; 5xx is left to a server that reached no outcome, where resending with the same
 * key is safe. REJECTED and FAILED are both terminal and recorded, so both answer 422 and the
 * `status` field tells them apart. A replay answers with the transaction's current status, not
 * the first answer's: a PENDING_REFERENCE first answered 202 is replayed as 200 or 422 once the
 * worker has resolved it.
 */
function resultStatus(status: WagerTransactionStatus): number {
  switch (status) {
    case WagerTransactionStatus.Processed:
      return 200;
    case WagerTransactionStatus.PendingReference:
      return 202;
    case WagerTransactionStatus.Rejected:
    case WagerTransactionStatus.Failed:
      return 422;
    case WagerTransactionStatus.Pending:
      throw new Error('a use case never answers with a PENDING transaction');
  }
}

/** `{ key: value }` when the value is present, `{}` otherwise: absent fields are omitted. */
function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return value === undefined ? {} : ({ [key]: value } as { [P in K]?: V });
}

function resultBody(
  transaction: WagerTransaction,
  idempotentReplay: boolean,
): WagerTransactionResultBody {
  return {
    transactionId: transaction.id,
    status: transaction.status,
    ...optional('failureCode', transaction.failureCode),
    ...optional('balance', transaction.observedBalance?.toJSON()),
    idempotentReplay,
  };
}

export function presentApplyOutcome(outcome: ApplyWagerTransactionOutcome): HttpResult {
  switch (outcome.type) {
    case 'RESULT':
      return {
        status: resultStatus(outcome.transaction.status),
        body: resultBody(outcome.transaction, outcome.idempotentReplay),
      };
    case 'IDEMPOTENCY_CONFLICT':
      return errorResult(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'this Idempotency-Key was already used with a different payload',
      );
    case 'EXTERNAL_TRANSACTION_CONFLICT':
      return errorResult(
        409,
        'EXTERNAL_TRANSACTION_ID_CONFLICT',
        'this provider transaction was already submitted with another Idempotency-Key',
      );
    case 'WALLET_NOT_FOUND':
      return errorResult(404, 'WALLET_NOT_FOUND', 'the wallet does not exist');
    case 'DUPLICATE_DELIVERY':
    case 'MESSAGE_ID_CONFLICT':
      throw new Error(`${outcome.type} only happens on queue delivery, never over HTTP`);
  }
}

function transactionView(transaction: WagerTransaction): WagerTransactionView {
  return {
    transactionId: transaction.id,
    providerId: transaction.providerId,
    externalTransactionId: transaction.externalTransactionId,
    playerId: transaction.playerId,
    walletId: transaction.walletId,
    roundId: transaction.roundId,
    gameId: transaction.gameId,
    kind: transaction.kind,
    money: transaction.money.toJSON(),
    ...optional('referenceExternalTransactionId', transaction.referenceExternalTransactionId),
    ...optional('referenceTransactionId', transaction.referenceTransactionId),
    status: transaction.status,
    ...optional('failureCode', transaction.failureCode),
    ...optional('balance', transaction.observedBalance?.toJSON()),
    attempts: transaction.attempts,
    ...optional('nextAttemptAt', transaction.nextAttemptAt?.toISOString()),
    createdAt: transaction.createdAt.toISOString(),
    ...optional('processedAt', transaction.processedAt?.toISOString()),
  };
}

/** 200 with the transaction view, or 404 TRANSACTION_NOT_FOUND. */
export function presentTransaction(transaction: WagerTransaction | undefined): HttpResult {
  if (transaction === undefined) {
    return errorResult(404, 'TRANSACTION_NOT_FOUND', 'the transaction does not exist');
  }
  return { status: 200, body: transactionView(transaction) };
}
