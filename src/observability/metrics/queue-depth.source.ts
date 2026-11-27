import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueUrls } from '../../messaging/sqs/queue-urls.ts';
import type { GaugeReading, GaugeSource } from './gauges.ts';

const COUNT = /^\d+$/;

function messageCount(value: string | undefined, attribute: string): number {
  const parsed = Number(value);
  if (value === undefined || !COUNT.test(value) || !Number.isSafeInteger(parsed)) {
    throw new Error(`queue attribute ${attribute} is not a count`);
  }
  return parsed;
}

/** Visible and in-flight messages of each queue, by name. */
export class QueueDepthSource implements GaugeSource {
  readonly source = 'sqs';
  private readonly queueNames: readonly string[];

  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrls,
    queueNames: readonly string[],
  ) {
    // A name given twice would write the same series twice, which the format forbids.
    this.queueNames = [...new Set(queueNames)];
  }

  async read(signal: AbortSignal): Promise<readonly GaugeReading[]> {
    const perQueue = await Promise.all(
      this.queueNames.map(async (queue): Promise<GaugeReading[]> => {
        const { Attributes } = await this.client.send(
          new GetQueueAttributesCommand({
            QueueUrl: await this.queues.urlOf(queue),
            AttributeNames: [
              'ApproximateNumberOfMessages',
              'ApproximateNumberOfMessagesNotVisible',
            ],
          }),
          { abortSignal: signal },
        );
        return [
          {
            name: 'sqs_queue_messages',
            labels: { queue, state: 'visible' },
            value: messageCount(
              Attributes?.ApproximateNumberOfMessages,
              'ApproximateNumberOfMessages',
            ),
          },
          {
            name: 'sqs_queue_messages',
            labels: { queue, state: 'in_flight' },
            value: messageCount(
              Attributes?.ApproximateNumberOfMessagesNotVisible,
              'ApproximateNumberOfMessagesNotVisible',
            ),
          },
        ];
      }),
    );
    return perQueue.flat();
  }
}
