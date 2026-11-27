import { validate } from '../../http/validation.ts';
import type {
  Disposition,
  QueueMessage,
  QueueMessageHandler,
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
        detail: result.details.map(({ field, message: rule }) => `${field}: ${rule}`).join('; '),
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
      return dispositionForError(error, messageId);
    }
  }
}
