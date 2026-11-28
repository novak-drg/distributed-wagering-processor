import {
  CreateQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  QueueDoesNotExist,
  SetQueueAttributesCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { type AppConfig, loadConfig } from '../../config/env.schema.ts';
import { type AppLogger, createLogger } from '../../observability/logging/logger.ts';
import { startupFailureFields } from '../../observability/logging/startup-failure.ts';
import { createSqsClient } from './sqs.client.ts';

const VISIBILITY_TIMEOUT_SECONDS = 30;

/**
 * How long the DLQ keeps a message: 14 days, the most SQS allows. A message that ran out of
 * attempts leaves no row in the database and is redriven by hand, so it must outlive the default
 * 4 days (a long weekend plus a slow reaction).
 */
const DLQ_MESSAGE_RETENTION_SECONDS = 14 * 24 * 60 * 60;

/** The most receives SQS accepts as the maxReceiveCount of a RedrivePolicy. */
const SQS_REDRIVE_MAX_RECEIVE_COUNT = 1000;

/**
 * maxReceiveCount of the wager queue's RedrivePolicy, from the consumer's own limit. The consumer
 * dead-letters with a reason at its limit; the broker's redrive is only the net for a message that
 * brings the process down, so it sits above the consumer's limit and never moves a message the
 * consumer would still evaluate.
 */
export function redriveMaxReceiveCount(consumerLimit: number): number {
  // Twice: receives that are not evaluations count too, such as the releases of a stop.
  return Math.min(2 * consumerLimit, SQS_REDRIVE_MAX_RECEIVE_COUNT);
}

export interface EnsuredQueue {
  readonly url: string;
  readonly arn: string;
}

async function findQueueUrl(client: SQSClient, queueName: string): Promise<string | undefined> {
  try {
    const { QueueUrl } = await client.send(new GetQueueUrlCommand({ QueueName: queueName }));
    return QueueUrl;
  } catch (error) {
    if (error instanceof QueueDoesNotExist) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Creates the queue when missing, otherwise converges its mutable attributes. A plain CreateQueue
 * on an existing queue with different attributes fails on real SQS (QueueNameExists), which would
 * make a changed SQS_MAX_RECEIVE_COUNT break re-runs.
 */
async function ensureFifoQueue(
  client: SQSClient,
  logger: AppLogger,
  queueName: string,
  mutableAttributes: Record<string, string>,
): Promise<EnsuredQueue> {
  let url = await findQueueUrl(client, queueName);
  const action = url ? 'updated' : 'created';
  if (url) {
    await client.send(
      new SetQueueAttributesCommand({ QueueUrl: url, Attributes: mutableAttributes }),
    );
  } else {
    const created = await client.send(
      new CreateQueueCommand({
        QueueName: queueName,
        Attributes: { FifoQueue: 'true', ...mutableAttributes },
      }),
    );
    url = created.QueueUrl;
  }
  if (!url) {
    throw new Error(`SQS returned no URL for queue ${queueName}`);
  }
  const { Attributes } = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: url, AttributeNames: ['QueueArn'] }),
  );
  const arn = Attributes?.QueueArn;
  if (!arn) {
    throw new Error(`SQS returned no ARN for queue ${queueName}`);
  }
  logger.info({ queueName, queueUrl: url, action }, 'queue ensured');
  return { url, arn };
}

export interface BootstrappedQueues {
  /** The wager transactions queue, redriving to the DLQ after redriveMaxReceiveCount receives. */
  readonly queue: EnsuredQueue;
  readonly dlq: EnsuredQueue;
  /** Where the outbox publisher sends the events; no redrive, its consumer is outside. */
  readonly events: EnsuredQueue;
}

export async function bootstrapQueues(
  client: SQSClient,
  config: Pick<AppConfig, 'sqs'>,
  logger: AppLogger,
): Promise<BootstrappedQueues> {
  const { wagerQueueName, wagerDlqName, eventsQueueName, maxReceiveCount } = config.sqs;
  for (const name of [wagerQueueName, wagerDlqName, eventsQueueName]) {
    if (!name.endsWith('.fifo')) {
      throw new Error(`FIFO queue names must end with ".fifo": ${name}`);
    }
  }

  const attributes = {
    ContentBasedDeduplication: 'false',
    VisibilityTimeout: String(VISIBILITY_TIMEOUT_SECONDS),
  };
  const dlq = await ensureFifoQueue(client, logger, wagerDlqName, {
    ...attributes,
    MessageRetentionPeriod: String(DLQ_MESSAGE_RETENTION_SECONDS),
  });
  const queue = await ensureFifoQueue(client, logger, wagerQueueName, {
    ...attributes,
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: dlq.arn,
      maxReceiveCount: redriveMaxReceiveCount(maxReceiveCount),
    }),
  });
  const events = await ensureFifoQueue(client, logger, eventsQueueName, attributes);
  return { queue, dlq, events };
}

/**
 * The line a failed bootstrap prints: the problems of an invalid configuration, else the name and
 * code of the error. Never its message, which an SDK error may fill with request details.
 */
export function bootstrapFailureLine(error: unknown): string {
  return JSON.stringify({
    level: 'error',
    msg: 'queue bootstrap failed',
    ...startupFailureFields(error),
  });
}

async function main(): Promise<void> {
  let client: SQSClient | undefined;
  try {
    const config = loadConfig(process.env);
    const logger = createLogger(config);
    client = createSqsClient(config);
    await bootstrapQueues(client, config, logger);
    logger.info('queue bootstrap finished');
  } catch (error) {
    console.error(bootstrapFailureLine(error));
    process.exitCode = 1;
  } finally {
    client?.destroy();
  }
}

if (import.meta.main) {
  await main();
}
