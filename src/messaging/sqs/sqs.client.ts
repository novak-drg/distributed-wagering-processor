import { SQSClient } from '@aws-sdk/client-sqs';
import type { AppConfig } from '../../config/env.schema.ts';

export function createSqsClient(config: Pick<AppConfig, 'aws' | 'sqs'>): SQSClient {
  return new SQSClient({
    region: config.aws.region,
    endpoint: config.sqs.endpoint,
    credentials: {
      accessKeyId: config.aws.accessKeyId,
      secretAccessKey: config.aws.secretAccessKey,
    },
    // Bounds requests left running after a readiness check gave up on them.
    requestHandler: { connectionTimeout: 3000, requestTimeout: 10000 },
  });
}
