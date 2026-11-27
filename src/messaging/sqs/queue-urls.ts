import { GetQueueUrlCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { SQS_CALL_TIMEOUT_MS } from './sqs.client.ts';

/** Queue URLs by name, looked up once with GetQueueUrl; a failed lookup is not cached. */
export class QueueUrls {
  /** Lookups by queue name, settled or not, so concurrent callers share one call. */
  private readonly lookups = new Map<string, Promise<string>>();

  constructor(private readonly client: SQSClient) {}

  urlOf(queueName: string): Promise<string> {
    const known = this.lookups.get(queueName);
    if (known !== undefined) {
      return known;
    }
    const lookup = this.lookUp(queueName);
    this.lookups.set(queueName, lookup);
    lookup.catch(() => {
      // Only this failed lookup is forgotten, never one started after it.
      if (this.lookups.get(queueName) === lookup) {
        this.lookups.delete(queueName);
      }
    });
    return lookup;
  }

  private async lookUp(queueName: string): Promise<string> {
    const { QueueUrl } = await this.client.send(new GetQueueUrlCommand({ QueueName: queueName }), {
      abortSignal: AbortSignal.timeout(SQS_CALL_TIMEOUT_MS),
    });
    if (QueueUrl === undefined || QueueUrl === '') {
      throw new Error('GetQueueUrl returned no URL');
    }
    return QueueUrl;
  }
}
