import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  type Message,
  type MessageAttributeValue,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SendMessageCommandInput,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { ConfigError } from '../src/config/env.schema.ts';
import { SQS_CALL_TIMEOUT_MS } from '../src/messaging/sqs/sqs.client.ts';
import { TRACE_CONTEXT_ATTRIBUTE_NAMES } from '../src/messaging/sqs/sqs-tracing.ts';
import { safeErrorFields } from '../src/shared/error-fields.ts';

// Moves dead letters back to the wager queue in the order the DLQ hands them out, whatever their
// reason. Each copy keeps the body, the group and the trace attributes under a new deduplication
// id, and leaves the DLQ only once it was sent: a run that stops in between leaves the message in
// both queues, and the inbox takes the second copy as a duplicate.
// A message that fails for good goes back to the DLQ when the consumer evaluates it again: that
// is harmless, and it shows in the consumer's metrics.

/** The reason counted for a dead letter without one the consumer wrote: SQS moved it itself. */
export const UNKNOWN_REASON = 'UNKNOWN';
/** `usage`: bad arguments or configuration, nothing was received. */
export const EXIT_CODES = { done: 0, failed: 1, usage: 2 } as const;

/** The attributes the consumer reads, copied when the dead letter has them. */
const FORWARDED_ATTRIBUTES = ['correlationId', ...TRACE_CONTEXT_ATTRIBUTE_NAMES] as const;
/** The consumer writes reasons as codes; anything else is never printed. */
const REASON_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/** Bad arguments; the message never repeats what was typed. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/**
 * The delete of a dead letter failed after its copy was sent: the message is in both queues. The
 * run stops there; running it again is safe, since the inbox applies the second copy as a
 * duplicate.
 */
export class DeadLetterNotDeletedError extends Error {
  override readonly name = 'DeadLetterNotDeleted';

  constructor(override readonly cause: unknown) {
    super(
      'sent back to the wager queue but not deleted from the DLQ; running again is safe: the message has one effect',
    );
  }
}

/** The most messages to move: --limit, 10 without it. */
export function parseLimit(args: readonly string[]): number {
  let text = '';
  try {
    const options = { limit: { type: 'string', default: '10' } } as const;
    text = parseArgs({ args: [...args], strict: true, options }).values.limit;
  } catch {
    // Refused below, with the same message as a bad --limit.
  }
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text)) || Number(text) < 1) {
    throw new UsageError('the only option is --limit <n>, with n a positive integer');
  }
  return Number(text);
}

/** The deadLetterReason of a copy, or UNKNOWN_REASON when it has none that is a code. */
export function reasonOf(message: Message): string {
  const reason = message.MessageAttributes?.deadLetterReason?.StringValue;
  return reason !== undefined && REASON_CODE.test(reason) ? reason : UNKNOWN_REASON;
}

/**
 * The send of `message` back to `queueUrl` under `deduplicationId`: within its deduplication
 * window, the FIFO queue would drop a copy sent under the id of the original.
 */
export function redriveInput(
  queueUrl: string,
  message: Message,
  deduplicationId: string,
): SendMessageCommandInput {
  const attributes: Record<string, MessageAttributeValue> = {};
  for (const name of FORWARDED_ATTRIBUTES) {
    const value = message.MessageAttributes?.[name]?.StringValue;
    if (value !== undefined && value !== '') {
      attributes[name] = { DataType: 'String', StringValue: value };
    }
  }
  return {
    QueueUrl: queueUrl,
    MessageBody: message.Body,
    MessageGroupId: message.Attributes?.MessageGroupId,
    MessageDeduplicationId: deduplicationId,
    ...(Object.keys(attributes).length === 0 ? {} : { MessageAttributes: attributes }),
  };
}

export interface RedriveTarget {
  readonly client: SQSClient;
  readonly queueUrl: string;
  readonly deadLetterQueueUrl: string;
}

/**
 * The printed line: what moved (sent and deleted from the DLQ), in total and by reason; and, only
 * when there is one, the message sent whose delete failed.
 */
export interface RedriveSummary {
  moved: number;
  readonly reasons: Record<string, number>;
  sentNotDeleted?: number;
}

const deadline = () => ({ abortSignal: AbortSignal.timeout(SQS_CALL_TIMEOUT_MS) });

/**
 * Moves at most `limit` messages, and no more than the DLQ held when the run started, so the run
 * ends even while the consumer sends a permanent failure back; it also ends on an empty receive.
 * It receives only as many as it still moves, so it holds none back. A failure stops the run:
 * what it received and did not move comes back once the visibility timeout of the DLQ ends.
 */
export async function redrive(
  { client, queueUrl, deadLetterQueueUrl }: RedriveTarget,
  limit: number,
  summary: RedriveSummary,
  newId: () => string = randomUUID,
): Promise<void> {
  const { Attributes } = await client.send(
    new GetQueueAttributesCommand({
      QueueUrl: deadLetterQueueUrl,
      AttributeNames: ['ApproximateNumberOfMessages'],
    }),
    deadline(),
  );
  const ceiling = Math.min(limit, Number(Attributes?.ApproximateNumberOfMessages ?? 0));
  while (summary.moved < ceiling) {
    const { Messages = [] } = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: deadLetterQueueUrl,
        MaxNumberOfMessages: Math.min(10, ceiling - summary.moved),
        WaitTimeSeconds: 1,
        MessageSystemAttributeNames: ['MessageGroupId'],
        MessageAttributeNames: ['deadLetterReason', ...FORWARDED_ATTRIBUTES],
      }),
      deadline(),
    );
    if (Messages.length === 0) {
      return;
    }
    for (const message of Messages) {
      await client.send(
        new SendMessageCommand(redriveInput(queueUrl, message, newId())),
        deadline(),
      );
      const { ReceiptHandle } = message;
      try {
        await client.send(
          new DeleteMessageCommand({ QueueUrl: deadLetterQueueUrl, ReceiptHandle }),
          deadline(),
        );
      } catch (error) {
        summary.sentNotDeleted = (summary.sentNotDeleted ?? 0) + 1;
        throw new DeadLetterNotDeletedError(error);
      }
      const reason = reasonOf(message);
      summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
      summary.moved += 1;
    }
  }
}

/** safeErrorFields without the stack: one line on stderr. */
function errorFields(error: unknown): Record<string, unknown> {
  const { stack: _stack, ...safe } = safeErrorFields(error);
  return safe;
}

/** The fields of the error line: which error, and for our own errors what it means. */
function failureFields(error: unknown): Record<string, unknown> {
  if (error instanceof UsageError || error instanceof ConfigError) {
    // Bad input names options, variables and rules, never values.
    return { errorName: error.name, reason: error.message };
  }
  if (error instanceof DeadLetterNotDeletedError) {
    // The call's own error by name and code under cause*, so its name is not read as the outcome.
    const { errorName, ...cause } = errorFields(error.cause);
    return {
      errorName: error.name,
      reason: error.message,
      causeName: errorName,
      ...(cause.code === undefined ? {} : { causeCode: cause.code }),
    };
  }
  return errorFields(error);
}

/** The error line of a failure and its exit code; only bad input names a rule. */
export function failureOf(error: unknown): { readonly line: string; readonly code: number } {
  const usage = error instanceof UsageError || error instanceof ConfigError;
  return {
    line: JSON.stringify({ level: 'error', msg: 'dlq redrive failed', ...failureFields(error) }),
    code: usage ? EXIT_CODES.usage : EXIT_CODES.failed,
  };
}
