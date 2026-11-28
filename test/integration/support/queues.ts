import { randomUUID } from 'node:crypto';
import {
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  type Message,
  QueueDoesNotExist,
  ReceiveMessageCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { bootstrapQueues } from '../../../src/messaging/sqs/bootstrap-queues.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import { createLogger } from '../../../src/observability/logging/logger.ts';
import { integrationConfig } from './env.ts';

/** Which of the three queues of a test. */
export type TestQueueRole = 'queue' | 'dlq' | 'events';

export interface TestQueuesOptions {
  /**
   * SQS_MAX_RECEIVE_COUNT in `env`, the consumer's limit; the redrive policy of the wager queue gets
   * redriveMaxReceiveCount of it. Defaults to 5.
   */
  readonly maxReceiveCount?: number;
  /**
   * VisibilityTimeout of the wager queue and its DLQ, set after the bootstrap gave them the
   * production 30 s. The events queue keeps 30 s.
   */
  readonly visibilityTimeoutSeconds?: number;
}

export interface SendOptions {
  /** Defaults to `test-group`. */
  readonly groupId?: string;
  /** Defaults to a new UUID, so every send is delivered. */
  readonly deduplicationId?: string;
  /** Sent as the correlationId String message attribute; no attribute when absent. */
  readonly correlationId?: string;
}

export interface ReceiveOptions {
  /** 1 to 10; defaults to 10. */
  readonly maxMessages?: number;
  /** Long poll in seconds; defaults to 0. */
  readonly waitTimeSeconds?: number;
  /** Overrides the queue's visibility timeout for the messages received. */
  readonly visibilityTimeoutSeconds?: number;
}

/** ApproximateNumberOfMessages and ApproximateNumberOfMessagesNotVisible, exact on MiniStack. */
export interface QueueCounts {
  readonly visible: number;
  readonly notVisible: number;
}

export interface TestQueues {
  readonly names: Readonly<Record<TestQueueRole, string>>;
  readonly urls: Readonly<Record<TestQueueRole, string>>;
  /** The overrides for integrationConfig and integrationEnv that point the app at these queues. */
  readonly env: Readonly<Record<string, string>>;
  /** A client of its own, destroyed by delete(). */
  readonly client: SQSClient;
  /** Sends `body` to the wager queue; resolves with the broker's MessageId. */
  send(body: string, options?: SendOptions): Promise<string>;
  /** Receives with every system and message attribute, without deleting anything. */
  receive(role: TestQueueRole, options?: ReceiveOptions): Promise<Message[]>;
  /** Deletes one received message. */
  deleteMessage(role: TestQueueRole, message: Message): Promise<void>;
  counts(role: TestQueueRole): Promise<QueueCounts>;
  /** Deletes the three queues (one already gone is fine) and destroys the client. */
  delete(): Promise<void>;
}

const silent = createLogger({ logLevel: 'silent', serviceName: 'test-queues' });

function countOf(value: string | undefined): number {
  const count = Number(value);
  if (value === undefined || !Number.isInteger(count)) {
    throw new Error('the queue returned no message count');
  }
  return count;
}

/**
 * Three FIFO queues of a test file, `it-<8 hex>-wager-transactions.fifo`, its DLQ and
 * `it-<8 hex>-wager-events.fifo`, created by the production bootstrap with the production
 * attributes. Call delete() in afterAll.
 */
export async function createTestQueues(options: TestQueuesOptions = {}): Promise<TestQueues> {
  const prefix = `it-${randomUUID().slice(0, 8)}`;
  const names: Record<TestQueueRole, string> = {
    queue: `${prefix}-wager-transactions.fifo`,
    dlq: `${prefix}-wager-transactions-dlq.fifo`,
    events: `${prefix}-wager-events.fifo`,
  };
  const env: Record<string, string> = {
    SQS_WAGER_QUEUE_NAME: names.queue,
    SQS_WAGER_DLQ_NAME: names.dlq,
    SQS_EVENTS_QUEUE_NAME: names.events,
    SQS_MAX_RECEIVE_COUNT: String(options.maxReceiveCount ?? 5),
  };
  const config = integrationConfig(env);
  const client = createSqsClient(config);

  /** Deletes the three queues by name, so a half-finished bootstrap leaves nothing either. */
  const deleteQueues = async (): Promise<void> => {
    const results = await Promise.allSettled(
      Object.values(names).map(async (QueueName) => {
        const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName }));
        await client.send(new DeleteQueueCommand({ QueueUrl }));
      }),
    );
    const failed = results.find(
      (result) => result.status === 'rejected' && !(result.reason instanceof QueueDoesNotExist),
    );
    if (failed?.status === 'rejected') {
      throw failed.reason;
    }
  };

  let urls: Record<TestQueueRole, string>;
  try {
    const bootstrapped = await bootstrapQueues(client, config, silent);
    urls = {
      queue: bootstrapped.queue.url,
      dlq: bootstrapped.dlq.url,
      events: bootstrapped.events.url,
    };
    if (options.visibilityTimeoutSeconds !== undefined) {
      for (const QueueUrl of [urls.queue, urls.dlq]) {
        await client.send(
          new SetQueueAttributesCommand({
            QueueUrl,
            Attributes: { VisibilityTimeout: String(options.visibilityTimeoutSeconds) },
          }),
        );
      }
    }
  } catch (error) {
    await deleteQueues().finally(() => client.destroy());
    throw error;
  }

  return {
    names,
    urls,
    env,
    client,
    async send(body, sendOptions = {}) {
      const { MessageId } = await client.send(
        new SendMessageCommand({
          QueueUrl: urls.queue,
          MessageBody: body,
          MessageGroupId: sendOptions.groupId ?? 'test-group',
          MessageDeduplicationId: sendOptions.deduplicationId ?? randomUUID(),
          ...(sendOptions.correlationId === undefined
            ? {}
            : {
                MessageAttributes: {
                  correlationId: { DataType: 'String', StringValue: sendOptions.correlationId },
                },
              }),
        }),
      );
      if (MessageId === undefined) {
        throw new Error('SendMessage returned no MessageId');
      }
      return MessageId;
    },
    async receive(role, receiveOptions = {}) {
      const { Messages } = await client.send(
        new ReceiveMessageCommand({
          QueueUrl: urls[role],
          MaxNumberOfMessages: receiveOptions.maxMessages ?? 10,
          WaitTimeSeconds: receiveOptions.waitTimeSeconds ?? 0,
          VisibilityTimeout: receiveOptions.visibilityTimeoutSeconds,
          MessageSystemAttributeNames: ['All'],
          MessageAttributeNames: ['All'],
        }),
      );
      return Messages ?? [];
    },
    async deleteMessage(role, message) {
      await client.send(
        new DeleteMessageCommand({ QueueUrl: urls[role], ReceiptHandle: message.ReceiptHandle }),
      );
    },
    async counts(role) {
      const { Attributes } = await client.send(
        new GetQueueAttributesCommand({
          QueueUrl: urls[role],
          AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        }),
      );
      return {
        visible: countOf(Attributes?.ApproximateNumberOfMessages),
        notVisible: countOf(Attributes?.ApproximateNumberOfMessagesNotVisible),
      };
    },
    async delete() {
      try {
        await deleteQueues();
      } finally {
        client.destroy();
      }
    },
  };
}
