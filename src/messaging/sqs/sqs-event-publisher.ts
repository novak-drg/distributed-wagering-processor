import {
  type MessageAttributeValue,
  SendMessageBatchCommand,
  type SendMessageBatchRequestEntry,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { EventPublisher, PublishResult } from '../application/event-publisher.ts';
import type { OutboxMessage } from '../domain/outbox-message.ts';
import type { QueueUrls } from './queue-urls.ts';
import { SQS_CALL_TIMEOUT_MS } from './sqs.client.ts';
import { toSqsMessageBody } from './sqs-message-body.ts';

/** Entries one SendMessageBatch accepts. */
const MAX_BATCH_ENTRIES = 10;

/** Code of a message the broker answered for neither as accepted nor as refused. */
const MISSING_RESULT = 'MISSING_RESULT';

/** Code of a refusal whose own code is missing or not a short token. */
const UNKNOWN_ERROR = 'UNKNOWN_ERROR';

// A broker code is a short token; it ends up in a metric label and a log field.
const ERROR_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

// What SQS accepts as MessageGroupId: 1 to 128 ASCII letters, digits and punctuation.
const MESSAGE_GROUP_ID = /^[\x21-\x7E]{1,128}$/;

// The correlationId rule of the HTTP header and of the queue consumer.
const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/** The wallet of the event, its unit of ordering; the aggregate when the payload has no usable one. */
function groupIdOf(message: OutboxMessage): string {
  const { data } = message.payload;
  const walletId =
    typeof data === 'object' && data !== null ? Reflect.get(data, 'walletId') : undefined;
  return typeof walletId === 'string' && MESSAGE_GROUP_ID.test(walletId)
    ? walletId
    : message.aggregateId;
}

function attributesOf(message: OutboxMessage): Record<string, MessageAttributeValue> {
  const attributes: Record<string, MessageAttributeValue> = {
    eventType: { DataType: 'String', StringValue: message.eventType },
  };
  const { correlationId } = message.payload;
  // An attribute SQS refuses would fail the entry on every attempt; the body carries the id anyway.
  if (typeof correlationId === 'string' && CORRELATION_ID.test(correlationId)) {
    attributes.correlationId = { DataType: 'String', StringValue: correlationId };
  }
  return attributes;
}

function entryOf(message: OutboxMessage): SendMessageBatchRequestEntry {
  return {
    Id: message.id,
    MessageBody: toSqsMessageBody(message.payload),
    MessageGroupId: groupIdOf(message),
    // The event id: a send repeated after a failure is dropped by the queue.
    MessageDeduplicationId: message.id,
    MessageAttributes: attributesOf(message),
  };
}

function codeOf(code: string | undefined): string {
  return code !== undefined && ERROR_CODE.test(code) ? code : UNKNOWN_ERROR;
}

/** Publishes outbox messages to one FIFO queue, at most one SendMessageBatch per call. */
export class SqsEventPublisher implements EventPublisher {
  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrls,
    private readonly queueName: string,
  ) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishResult> {
    if (messages.length === 0) {
      return { published: new Set(), failed: new Map() };
    }
    if (messages.length > MAX_BATCH_ENTRIES) {
      throw new RangeError('one publish takes at most 10 messages');
    }
    const queueUrl = await this.queues.urlOf(this.queueName);
    const { Successful, Failed } = await this.client.send(
      new SendMessageBatchCommand({ QueueUrl: queueUrl, Entries: messages.map(entryOf) }),
      { abortSignal: AbortSignal.timeout(SQS_CALL_TIMEOUT_MS) },
    );

    const ids = new Set(messages.map((message) => message.id));
    const failed = new Map<string, string>();
    for (const entry of Failed ?? []) {
      if (entry.Id !== undefined && ids.has(entry.Id)) {
        failed.set(entry.Id, codeOf(entry.Code));
      }
    }
    const published = new Set<string>();
    for (const entry of Successful ?? []) {
      // A refusal wins: sending an accepted event again is harmless, dropping a refused one is not.
      if (entry.Id !== undefined && ids.has(entry.Id) && !failed.has(entry.Id)) {
        published.add(entry.Id);
      }
    }
    for (const id of ids) {
      if (!published.has(id) && !failed.has(id)) {
        failed.set(id, MISSING_RESULT);
      }
    }
    return { published, failed };
  }
}
