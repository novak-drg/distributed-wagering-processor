import { validate } from '../../http/validation.ts';
import {
  boundedDetail,
  type Disposition,
  type QueueMessage,
  type QueueMessageHandler,
} from '../../messaging/application/queue-message.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';
import { InvalidCommandError, TransientFailureError } from '../../shared/errors.ts';
import type { Metrics } from '../../shared/metrics.ts';
import type {
  ApplyWagerTransaction,
  SubmitWagerTransactionCommand,
} from '../application/apply-wager-transaction.contract.ts';
import { toSubmitWagerTransactionBody } from '../http/wager-transaction.schemas.ts';
import { dispositionForError, dispositionForOutcome } from './message-disposition.ts';
import { wagerTransactionMessageSchema } from './wager-transaction-message.schema.ts';

/** The inbox consumer name: the same on every instance, so deduplication works across them. */
export const WAGER_TRANSACTIONS_CONSUMER = 'wager-transactions-consumer';

const INVALID_MESSAGE = 'INVALID_MESSAGE';

/** Validation problems listed in a detail; the others are only counted. */
const MAX_LISTED_ISSUES = 20;

/** `field: rule` of the first problems, then how many more there were; bounded in length. */
function validationDetail(details: readonly { field: string; message: string }[]): string {
  const listed = details
    .slice(0, MAX_LISTED_ISSUES)
    .map(({ field, message }) => `${field}: ${message}`);
  const more = details.length - listed.length;
  return boundedDetail(more > 0 ? `${listed.join('; ')}; and ${more} more` : listed.join('; '));
}

/** The disposition with its detail cut to the length a dead letter and a log line keep. */
function bounded(disposition: Disposition): Disposition {
  return disposition.action === 'ACK' || disposition.detail === undefined
    ? disposition
    : { ...disposition, detail: boundedDetail(disposition.detail) };
}

/** Validates a WagerTransactionRequested message and applies it with the same use case as HTTP. */
export class WagerTransactionMessageHandler implements QueueMessageHandler {
  constructor(
    private readonly apply: ApplyWagerTransaction,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
  ) {}

  async handle(message: QueueMessage): Promise<Disposition> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.body);
    } catch {
      return { action: 'DEAD_LETTER', reason: INVALID_MESSAGE, detail: 'body: is not valid JSON' };
    }
    // The details name the field and the rule, never the value; the messageId of an invalid
    // message is not trusted, so the disposition carries none.
    const result = validate(wagerTransactionMessageSchema, parsed, 'message');
    if (!result.success) {
      return {
        action: 'DEAD_LETTER',
        reason: INVALID_MESSAGE,
        detail: validationDetail(result.details),
      };
    }

    const { messageId, data } = result.data;
    const command: SubmitWagerTransactionCommand = {
      idempotencyKey: data.idempotencyKey,
      ...toSubmitWagerTransactionBody(data),
    };
    try {
      const outcome = await this.apply.execute(command, {
        correlationId: message.correlationId,
        causationId: messageId,
        inbox: { consumerName: WAGER_TRANSACTIONS_CONSUMER, messageId },
      });
      return dispositionForOutcome(outcome, messageId);
    } catch (error) {
      if (error instanceof TransientFailureError) {
        this.metrics.increment('transient_failures_total', { reason: error.reason });
      } else if (!(error instanceof InvalidCommandError)) {
        // A database or programming error: the disposition keeps only a code, so the stack is
        // logged here, or a bug on the queue would leave no trace of where it happened.
        this.logger.error(
          {
            brokerMessageId: message.brokerMessageId,
            messageId,
            receiveCount: message.receiveCount,
            ...safeErrorFields(error),
          },
          'queue message handler failed',
        );
      }
      return bounded(dispositionForError(error, messageId));
    }
  }
}
