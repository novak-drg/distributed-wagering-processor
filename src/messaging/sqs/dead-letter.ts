import type { MessageAttributeValue, SendMessageCommandInput } from '@aws-sdk/client-sqs';

/** The message being dead-lettered, as it was received from its source queue. */
export interface DeadLetterSource {
  readonly brokerMessageId: string;
  readonly body: string;
  readonly groupId: string;
  readonly receiveCount: number;
  readonly correlationId: string;
  readonly queueName: string;
}

/** Longest deadLetterDetail; a longer detail is cut to this many characters. */
export const DEAD_LETTER_DETAIL_MAX_LENGTH = 1024;

function text(value: string): MessageAttributeValue {
  return { DataType: 'String', StringValue: value };
}

/** `detail` cut to the maximum length, never in the middle of a surrogate pair. */
function boundedDetail(detail: string): string {
  if (detail.length <= DEAD_LETTER_DETAIL_MAX_LENGTH) {
    return detail;
  }
  const cut = detail.slice(0, DEAD_LETTER_DETAIL_MAX_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * The SendMessage input that copies `source` to the dead-letter queue with its reason. The body
 * goes unchanged, so the message can be redriven once fixed; the source MessageId is the
 * deduplication id, so two sends of the same delivery leave one copy.
 */
export function deadLetterMessage(
  queueUrl: string,
  source: DeadLetterSource,
  reason: string,
  detail: string | undefined,
  at: Date,
): SendMessageCommandInput {
  const attributes: Record<string, MessageAttributeValue> = {
    deadLetterReason: text(reason),
    sourceMessageId: text(source.brokerMessageId),
    sourceQueue: text(source.queueName),
    receiveCount: { DataType: 'Number', StringValue: String(source.receiveCount) },
    correlationId: text(source.correlationId),
    deadLetteredAt: text(at.toISOString()),
  };
  // SQS refuses an empty attribute value, so an empty detail is left out like a missing one.
  if (detail !== undefined && detail !== '') {
    attributes.deadLetterDetail = text(boundedDetail(detail));
  }
  return {
    QueueUrl: queueUrl,
    MessageBody: source.body,
    MessageGroupId: source.groupId,
    MessageDeduplicationId: source.brokerMessageId,
    MessageAttributes: attributes,
  };
}
