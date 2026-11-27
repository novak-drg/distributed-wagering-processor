import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config/env.schema.ts';

/**
 * Deadline of one SQS call of the workers, the SDK's own retries included: passed as
 * `{ abortSignal: AbortSignal.timeout(SQS_CALL_TIMEOUT_MS) }` to `client.send`.
 */
export const SQS_CALL_TIMEOUT_MS = 10_000;

export function createSqsClient(config: Pick<AppConfig, 'aws' | 'sqs'>): SQSClient {
  return new SQSClient({
    region: config.aws.region,
    endpoint: config.sqs.endpoint,
    credentials: {
      accessKeyId: config.aws.accessKeyId,
      secretAccessKey: config.aws.secretAccessKey,
    },
    // Bounds requests left running after a readiness check gave up on them. Without
    // throwOnRequestTimeout an overrun only prints a warning, outside the JSON log.
    requestHandler: { connectionTimeout: 3000, requestTimeout: 10000, throwOnRequestTimeout: true },
  });
}
