import { describe, expect, it } from 'bun:test';
import type { AppConfig } from '../../config/env.schema.ts';
import { createSqsClient } from './sqs.client.ts';

const base: Pick<AppConfig, 'aws' | 'sqs'> = {
  aws: { region: 'us-east-1', accessKeyId: 'test', secretAccessKey: 'test' },
  sqs: {
    endpoint: 'http://localhost:4566',
    wagerQueueName: 'wager-transactions.fifo',
    wagerDlqName: 'wager-transactions-dlq.fifo',
    eventsQueueName: 'wager-events.fifo',
    maxReceiveCount: 10,
  },
};

function tracingMiddleware(config: Parameters<typeof createSqsClient>[0]): string[] {
  const client = createSqsClient(config);
  try {
    return client.middlewareStack
      .identify()
      .filter((entry) => entry.startsWith('tracingMiddleware'));
  } finally {
    client.destroy();
  }
}

describe('createSqsClient', () => {
  it('adds no tracing middleware with tracing off or not configured', () => {
    expect(tracingMiddleware(base)).toEqual([]);
    expect(tracingMiddleware({ ...base, tracing: { enabled: false } })).toEqual([]);
  });

  it('adds the tracing middleware at the initialize step with tracing on', () => {
    const tracing = { enabled: true, otlpEndpoint: 'http://127.0.0.1:4318' } as const;

    expect(tracingMiddleware({ ...base, tracing })).toEqual(['tracingMiddleware - initialize']);
  });
});
