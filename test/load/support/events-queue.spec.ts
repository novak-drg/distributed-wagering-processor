import { describe, expect, it } from 'bun:test';
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import type { TestDatabase } from '../../integration/support/database.ts';
import { freshEventsQueue, recreateEventsQueue } from './events-queue.ts';

const URL = 'http://localhost:4577/000000000000/it-1-wager-events.fifo';
const NAME = 'it-1-wager-events.fifo';

const ATTRIBUTES = {
  QueueArn: 'arn:aws:sqs:us-east-1:000000000000:it-1-wager-events.fifo',
  CreatedTimestamp: '1',
  LastModifiedTimestamp: '1',
  VisibilityTimeout: '30',
  FifoQueue: 'true',
  ContentBasedDeduplication: 'false',
  ApproximateNumberOfMessages: '7',
  ApproximateNumberOfMessagesNotVisible: '0',
};

interface Broker {
  /** The attributes the recreated queue answers with, from what it was created with. */
  readonly recreated?: (created: Record<string, string>) => Record<string, string>;
  readonly createdUrl?: string;
}

/** A fake broker holding the events queue: what each call did, in order. */
function fakeQueues(broker: Broker = {}) {
  const calls: string[] = [];
  let created: Record<string, string> | undefined;
  const client = {
    async send(command: unknown) {
      if (command instanceof GetQueueAttributesCommand) {
        calls.push('get');
        if (created === undefined) {
          return { Attributes: ATTRIBUTES };
        }
        return {
          Attributes: broker.recreated?.(created) ?? {
            ...ATTRIBUTES,
            ...created,
            CreatedTimestamp: '2',
            LastModifiedTimestamp: '2',
            ApproximateNumberOfMessages: '0',
          },
        };
      }
      if (command instanceof DeleteQueueCommand) {
        calls.push('delete');
        return {};
      }
      if (command instanceof CreateQueueCommand) {
        calls.push('create');
        created = { ...command.input.Attributes };
        return { QueueUrl: broker.createdUrl ?? URL };
      }
      throw new Error('unexpected command');
    },
  } as unknown as SQSClient;
  const queues = {
    client,
    names: { queue: 'q', dlq: 'd', events: NAME },
    urls: { queue: 'q', dlq: 'd', events: URL },
  };
  return { queues, calls, created: () => created };
}

const databaseWith = (unpublished: number) =>
  ({ sql: async () => [{ unpublished }] }) as unknown as TestDatabase;

describe('recreateEventsQueue', () => {
  it('creates the queue again with the attributes it had, under the same URL', async () => {
    const fake = fakeQueues();

    const ms = await recreateEventsQueue(fake.queues);

    expect(ms).toBeGreaterThanOrEqual(0);
    expect(fake.calls).toEqual(['get', 'delete', 'create', 'get']);
    expect(fake.created()).toEqual({
      VisibilityTimeout: '30',
      FifoQueue: 'true',
      ContentBasedDeduplication: 'false',
    });
  });

  it('fails when the new queue has another URL than the instances use', async () => {
    const fake = fakeQueues({ createdUrl: `${URL}-other` });

    await expect(recreateEventsQueue(fake.queues)).rejects.toThrow('another URL');
  });

  it('fails when the new queue differs in an attribute', async () => {
    const fake = fakeQueues({
      recreated: (created) => ({ ...ATTRIBUTES, ...created, VisibilityTimeout: '60' }),
    });

    await expect(recreateEventsQueue(fake.queues)).rejects.toThrow('differs in VisibilityTimeout');
  });
});

describe('freshEventsQueue', () => {
  it('recreates the queue once every outbox row is published', async () => {
    const fake = fakeQueues();

    expect(await freshEventsQueue(databaseWith(0), fake.queues)).toBeGreaterThanOrEqual(0);
    expect(fake.calls).toContain('create');
  });

  it('leaves the queue alone while an outbox row is unpublished', async () => {
    const fake = fakeQueues();

    expect(await freshEventsQueue(databaseWith(3), fake.queues)).toBeNaN();
    expect(fake.calls).toEqual([]);
  });
});
