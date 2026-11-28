import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  QueueDoesNotExist,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { bootstrapQueues } from '../../../src/messaging/sqs/bootstrap-queues.ts';
import { QueueUrls } from '../../../src/messaging/sqs/queue-urls.ts';
import { createLogger } from '../../../src/observability/logging/logger.ts';
import { integrationConfig } from '../support/env.ts';
import { pollUntil } from '../support/poll.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { wagerMessage, wagerMessageBody } from '../support/wager-messages.ts';

// The queue bootstrap of the service (three FIFO queues, the redrive only on the wager queue) and
// the test queues built on it, against the SQS emulator.

setDefaultTimeout(30_000);

const MAX_RECEIVE_COUNT = 3;

let queues: TestQueues;
let client: SQSClient;

beforeAll(async () => {
  queues = await createTestQueues({ maxReceiveCount: MAX_RECEIVE_COUNT });
  client = queues.client;
});

afterAll(async () => {
  await queues?.delete();
});

async function attributesOf(queueUrl: string): Promise<Record<string, string>> {
  const { Attributes } = await client.send(
    new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ['All'] }),
  );
  return Attributes ?? {};
}

describe('bootstrapQueues', () => {
  it('creates the three queues as FIFO, without content-based deduplication, at 30 s', async () => {
    for (const role of ['queue', 'dlq', 'events'] as const) {
      expect(await attributesOf(queues.urls[role])).toMatchObject({
        FifoQueue: 'true',
        ContentBasedDeduplication: 'false',
        VisibilityTimeout: '30',
      });
    }
  });

  it('redrives the wager queue to its DLQ after twice the consumer limit of receives, and nothing else', async () => {
    const dlqArn = (await attributesOf(queues.urls.dlq)).QueueArn;
    const policy = JSON.parse((await attributesOf(queues.urls.queue)).RedrivePolicy ?? '{}');

    // The consumer dead-letters at MAX_RECEIVE_COUNT with a reason; the broker only well past it.
    expect(policy).toEqual({ deadLetterTargetArn: dlqArn, maxReceiveCount: 2 * MAX_RECEIVE_COUNT });
    expect(await attributesOf(queues.urls.dlq)).not.toContainKey('RedrivePolicy');
    expect(await attributesOf(queues.urls.events)).not.toContainKey('RedrivePolicy');
  });

  it('keeps the messages of the DLQ for 14 days, the SQS maximum, and the other queues for the default', async () => {
    const fourteenDays = String(14 * 24 * 60 * 60);

    expect((await attributesOf(queues.urls.dlq)).MessageRetentionPeriod).toBe(fourteenDays);
    for (const role of ['queue', 'events'] as const) {
      expect((await attributesOf(queues.urls[role])).MessageRetentionPeriod).toBe('345600');
    }
  });

  it('gives a DLQ created before without the retention its 14 days on the next run', async () => {
    const prefix = `it-${randomUUID().slice(0, 8)}`;
    const env = {
      ...queues.env,
      SQS_WAGER_QUEUE_NAME: `${prefix}-wager-transactions.fifo`,
      SQS_WAGER_DLQ_NAME: `${prefix}-wager-transactions-dlq.fifo`,
      SQS_EVENTS_QUEUE_NAME: `${prefix}-wager-events.fifo`,
    };
    const logger = createLogger({ logLevel: 'silent', serviceName: 'test' });
    const { QueueUrl: oldDlqUrl } = await client.send(
      new CreateQueueCommand({
        QueueName: env.SQS_WAGER_DLQ_NAME,
        Attributes: {
          FifoQueue: 'true',
          ContentBasedDeduplication: 'false',
          VisibilityTimeout: '30',
        },
      }),
    );
    try {
      expect((await attributesOf(oldDlqUrl ?? '')).MessageRetentionPeriod).toBe('345600');

      const bootstrapped = await bootstrapQueues(client, integrationConfig(env), logger);

      expect(bootstrapped.dlq.url).toBe(oldDlqUrl ?? '');
      expect((await attributesOf(bootstrapped.dlq.url)).MessageRetentionPeriod).toBe(
        String(14 * 24 * 60 * 60),
      );
    } finally {
      for (const name of [
        env.SQS_WAGER_QUEUE_NAME,
        env.SQS_WAGER_DLQ_NAME,
        env.SQS_EVENTS_QUEUE_NAME,
      ]) {
        const { QueueUrl } = await client
          .send(new GetQueueUrlCommand({ QueueName: name }))
          .catch(() => ({ QueueUrl: undefined }));
        if (QueueUrl) {
          await client.send(new DeleteQueueCommand({ QueueUrl }));
        }
      }
    }
  });

  it('converges the queues on a second run instead of failing, and a repeated run changes nothing', async () => {
    const logger = createLogger({ logLevel: 'silent', serviceName: 'test' });
    const config = integrationConfig({ ...queues.env, SQS_MAX_RECEIVE_COUNT: '7' });
    const before = await attributesOf(queues.urls.queue);

    const again = await bootstrapQueues(client, config, logger);

    expect(again.events.url).toBe(queues.urls.events);
    const policy = JSON.parse((await attributesOf(queues.urls.queue)).RedrivePolicy ?? '{}');
    expect(policy.maxReceiveCount).toBe(14);
    for (let run = 0; run < 2; run += 1) {
      await bootstrapQueues(client, integrationConfig(queues.env), logger);
      const after = await attributesOf(queues.urls.queue);
      expect(JSON.parse(after.RedrivePolicy ?? '{}')).toEqual(
        JSON.parse(before.RedrivePolicy ?? '{}'),
      );
      expect(after.VisibilityTimeout).toBe(before.VisibilityTimeout);
    }
  });

  it('refuses an events queue name without .fifo before any call', async () => {
    const name = `it-${randomUUID().slice(0, 8)}-events`;
    const config = integrationConfig({ ...queues.env, SQS_EVENTS_QUEUE_NAME: name });
    const logger = createLogger({ logLevel: 'silent', serviceName: 'test' });

    await expect(bootstrapQueues(client, config, logger)).rejects.toThrow(
      'FIFO queue names must end with ".fifo"',
    );
    await expect(client.send(new GetQueueUrlCommand({ QueueName: name }))).rejects.toBeInstanceOf(
      QueueDoesNotExist,
    );
  });
});

describe('QueueUrls against the emulator', () => {
  it('finds a queue by name and refuses a missing one', async () => {
    const urls = new QueueUrls(client);

    expect(await urls.urlOf(queues.names.events)).toBe(queues.urls.events);
    await expect(urls.urlOf(`it-${randomUUID().slice(0, 8)}-missing.fifo`)).rejects.toBeInstanceOf(
      QueueDoesNotExist,
    );
  });
});

describe('test queues', () => {
  it('sends a message with its group, deduplication id and correlation id, and counts it', async () => {
    const wallet = { id: Bun.randomUUIDv7(), playerId: 'player-1' };
    const message = wagerMessage(wallet);
    const brokerMessageId = await queues.send(JSON.stringify(message), {
      groupId: wallet.id,
      deduplicationId: message.messageId,
      correlationId: 'corr-test-queues',
    });

    expect(await queues.counts('queue')).toEqual({ visible: 1, notVisible: 0 });
    const [received] = await pollUntil('the message on the wager queue', async () => {
      const messages = await queues.receive('queue');
      return messages.length > 0 ? messages : undefined;
    });

    expect(received?.MessageId).toBe(brokerMessageId);
    expect(JSON.parse(received?.Body ?? '')).toEqual(message);
    expect(received?.Attributes).toMatchObject({
      MessageGroupId: wallet.id,
      MessageDeduplicationId: message.messageId,
      ApproximateReceiveCount: '1',
    });
    expect(received?.MessageAttributes?.correlationId).toMatchObject({
      DataType: 'String',
      StringValue: 'corr-test-queues',
    });
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 1 });

    if (received !== undefined) {
      await queues.deleteMessage('queue', received);
    }
    expect(await queues.counts('queue')).toEqual({ visible: 0, notVisible: 0 });
  });

  it('builds the message of the challenge with the key of section 9', () => {
    const wallet = { id: 'wallet-1', playerId: 'player-1' };
    const message = wagerMessage(wallet, {
      messageId: 'msg-123',
      data: { externalTransactionId: 'transaction-123' },
    });

    expect(message).toEqual({
      messageId: 'msg-123',
      type: 'WagerTransactionRequested',
      occurredAt: expect.any(String),
      data: {
        providerId: 'provider-a',
        externalTransactionId: 'transaction-123',
        idempotencyKey: 'provider-a:transaction-123',
        playerId: 'player-1',
        walletId: 'wallet-1',
        roundId: 'round-987',
        gameId: 'fortune-chimp',
        kind: 'BET',
        money: { amount: '25.00', currency: 'BRL' },
      },
    });
    expect(new Date(message.occurredAt).toISOString()).toBe(message.occurredAt);
    expect(JSON.parse(wagerMessageBody(wallet, { messageId: 'msg-123' })).messageId).toBe(
      'msg-123',
    );
  });

  it('applies a shorter visibility timeout to the wager queue and its DLQ only', async () => {
    const short = await createTestQueues({ visibilityTimeoutSeconds: 2 });
    try {
      expect((await attributesOf(short.urls.queue)).VisibilityTimeout).toBe('2');
      expect((await attributesOf(short.urls.dlq)).VisibilityTimeout).toBe('2');
      expect((await attributesOf(short.urls.events)).VisibilityTimeout).toBe('30');
      expect(short.env.SQS_MAX_RECEIVE_COUNT).toBe('5');
    } finally {
      await short.delete();
    }
    for (const name of Object.values(short.names)) {
      await expect(client.send(new GetQueueUrlCommand({ QueueName: name }))).rejects.toBeInstanceOf(
        QueueDoesNotExist,
      );
    }
  });
});
