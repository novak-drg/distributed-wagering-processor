import type { Disposition } from '../../messaging/application/queue-message.ts';
import {
  InvalidCommandError,
  PersistenceError,
  TransientFailureError,
} from '../../shared/errors.ts';
import type { ApplyWagerTransactionOutcome } from '../application/apply-wager-transaction.contract.ts';

/**
 * SQLSTATE classes 22 (data exception) and 23 (integrity constraint violation): the same message
 * fails the same way on every attempt.
 */
const PERMANENT_SQLSTATE = /^2[23][0-9A-Z]{3}$/;

/** The code and the constraint of a database failure; never its message. */
function persistenceDetail(error: PersistenceError): string {
  return error.constraint === undefined
    ? `code ${error.code}`
    : `code ${error.code}, constraint ${error.constraint}`;
}

/**
 * What becomes of a message the use case answered. ACK when the outcome is recorded or the message
 * was already handled; the dead-letter queue when it can never be applied as it is and nothing
 * recorded it as a transaction.
 */
export function dispositionForOutcome(
  outcome: ApplyWagerTransactionOutcome,
  messageId: string,
): Disposition {
  switch (outcome.type) {
    case 'RESULT':
      // PROCESSED, REJECTED (any failure code), PENDING_REFERENCE or, on a replay, FAILED.
      return { action: 'ACK', reason: outcome.transaction.status, messageId };
    case 'DUPLICATE_DELIVERY':
      return { action: 'ACK', reason: 'DUPLICATE_DELIVERY', messageId };
    case 'IDEMPOTENCY_CONFLICT':
    case 'EXTERNAL_TRANSACTION_CONFLICT':
    case 'WALLET_NOT_FOUND':
    case 'MESSAGE_ID_CONFLICT':
      return { action: 'DEAD_LETTER', reason: outcome.type, messageId };
  }
}

/**
 * What becomes of a message whose use case threw. A transient failure is retried; invalid input
 * and data or integrity errors repeat identically, so they go to the dead-letter queue; anything
 * unknown is retried until the receive limit. The detail never carries an error message, except
 * the domain message of InvalidCommandError, which never repeats input values.
 */
export function dispositionForError(error: unknown, messageId: string): Disposition {
  if (error instanceof InvalidCommandError) {
    return { action: 'DEAD_LETTER', reason: 'INVALID_COMMAND', detail: error.message, messageId };
  }
  if (error instanceof TransientFailureError) {
    return { action: 'RETRY', reason: error.reason, messageId };
  }
  if (error instanceof PersistenceError) {
    return {
      action: PERMANENT_SQLSTATE.test(error.code) ? 'DEAD_LETTER' : 'RETRY',
      reason: 'PERSISTENCE_ERROR',
      detail: persistenceDetail(error),
      messageId,
    };
  }
  return {
    action: 'RETRY',
    reason: 'UNEXPECTED_ERROR',
    detail: error instanceof Error ? error.name : typeof error,
    messageId,
  };
}
