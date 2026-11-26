import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { createSqsClient } from '../../src/messaging/sqs/sqs.client.ts';
import { integrationConfig } from './support/env.ts';
import { pollUntil } from './support/poll.ts';

setDefaultTimeout(30_000);

/**
 * These tests pin down the emulator behaviours the wager consumer will rely on. They run against
 * temporary FIFO queues with unique names, which are deleted afterwards.
 */
describe('SQS emulator behaviour (FIFO)', () => {
  let client: SQSClient;
  const createdQueueUrls: string[] = [];

  beforeAll(() => {
    client = createSqsClient(integrationConfig());
  });

  afterAll(async () => {
    await Promise.allSettled(
      createdQueueUrls.map((QueueUrl) => client.send(new DeleteQueueCommand({ QueueUrl }))),
    );
    client.destroy();
  });

  async function createFifoQueue(
    purpose: string,
    attributes: Record<string, string>,
  ): Promise<string> {
    const { QueueUrl } = await client.send(
      new CreateQueueCommand({
        QueueName: `it-${purpose}-${randomUUID().slice(0, 8)}.fifo`,
        Attributes: { FifoQueue: 'true', ContentBasedDeduplication: 'false', ...attributes },
      }),
    );
    if (!QueueUrl) {
      throw new Error('emulator returned no queue url');
    }
    createdQueueUrls.push(QueueUrl);
    return QueueUrl;
  }

  async function queueArn(QueueUrl: string): Promise<string> {
    const { Attributes } = await client.send(
      new GetQueueAttributesCommand({ QueueUrl, AttributeNames: ['QueueArn'] }),
    );
    const arn = Attributes?.QueueArn;
    if (!arn) {
      throw new Error('emulator returned no queue arn');
    }
    return arn;
  }

  async function send(
    QueueUrl: string,
    body: string,
    options: { group?: string; dedupId?: string } = {},
  ) {
    return client.send(
      new SendMessageCommand({
        QueueUrl,
        MessageBody: body,
        MessageGroupId: options.group ?? 'group-1',
        MessageDeduplicationId: options.dedupId ?? randomUUID(),
      }),
    );
  }

  async function receive(QueueUrl: string, max = 10, waitSeconds = 0): Promise<Message[]> {
    const { Messages } = await client.send(
      new ReceiveMessageCommand({
        QueueUrl,
        MaxNumberOfMessages: max,
        WaitTimeSeconds: waitSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount'],
      }),
    );
    return Messages ?? [];
  }

  async function remove(QueueUrl: string, message: Message): Promise<void> {
    await client.send(new DeleteMessageCommand({ QueueUrl, ReceiptHandle: message.ReceiptHandle }));
  }

  async function receiveOne(QueueUrl: string, timeoutMs = 10_000): Promise<Message> {
    return pollUntil(`a message on ${QueueUrl}`, async () => (await receive(QueueUrl, 1))[0], {
      timeoutMs,
    });
  }

  it('(a) preserves order within one MessageGroupId', async () => {
    const queue = await createFifoQueue('order', { VisibilityTimeout: '10' });
    const bodies = ['m1', 'm2', 'm3', 'm4', 'm5'];
    for (const body of bodies) {
      await send(queue, body);
    }

    const received: string[] = [];
    while (received.length < bodies.length) {
      const message = await receiveOne(queue);
      received.push(message.Body ?? '');
      await remove(queue, message);
    }

    expect(received).toEqual(bodies);
  });

  it('(b) redelivers a received but undeleted message after its visibility timeout', async () => {
    const queue = await createFifoQueue('visibility', { VisibilityTimeout: '1' });
    const sent = await send(queue, 'retry-me');

    const first = await receiveOne(queue);
    expect(first.MessageId).toBe(sent.MessageId);
    expect(first.Attributes?.ApproximateReceiveCount).toBe('1');
    // While in flight it must not be delivered again.
    expect(await receive(queue)).toEqual([]);

    const second = await receiveOne(queue, 6_000);
    expect(second.MessageId).toBe(sent.MessageId);
    expect(second.Attributes?.ApproximateReceiveCount).toBe('2');
  });

  it('(c) makes a message visible immediately when its visibility is changed to 0', async () => {
    const queue = await createFifoQueue('release', { VisibilityTimeout: '20' });
    const sent = await send(queue, 'release-me');

    const first = await receiveOne(queue);
    expect(await receive(queue)).toEqual([]);

    await client.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: queue,
        ReceiptHandle: first.ReceiptHandle,
        VisibilityTimeout: 0,
      }),
    );

    const again = await receiveOne(queue, 3_000);
    expect(again.MessageId).toBe(sent.MessageId);
  });

  it('(d) does not deliver a message twice when the MessageDeduplicationId repeats', async () => {
    const queue = await createFifoQueue('dedup', { VisibilityTimeout: '10' });
    const first = await send(queue, 'first-body', { dedupId: 'same-id' });
    const second = await send(queue, 'second-body', { dedupId: 'same-id' });
    expect(second.MessageId).toBe(first.MessageId);

    const delivered = await receive(queue, 10, 1);
    expect(delivered.map((message) => message.Body)).toEqual(['first-body']);
    for (const message of delivered) {
      await remove(queue, message);
    }
    expect(await receive(queue, 10, 1)).toEqual([]);
  });

  it('(e) moves a message to the DLQ after maxReceiveCount receives without delete', async () => {
    const maxReceiveCount = 2;
    const dlq = await createFifoQueue('dlq', { VisibilityTimeout: '10' });
    const queue = await createFifoQueue('source', {
      VisibilityTimeout: '1',
      RedrivePolicy: JSON.stringify({
        deadLetterTargetArn: await queueArn(dlq),
        maxReceiveCount,
      }),
    });
    const sent = await send(queue, 'poison');

    const receiveCounts: string[] = [];
    for (let attempt = 0; attempt < maxReceiveCount; attempt++) {
      const message = await receiveOne(queue, 6_000);
      receiveCounts.push(message.Attributes?.ApproximateReceiveCount ?? '');
    }
    expect(receiveCounts).toEqual(['1', '2']);

    // Like SQS, the redrive happens when a receive is attempted after the limit was reached, so
    // keep polling the source queue (as a consumer would) until the message shows up in the DLQ.
    let extraDeliveries = 0;
    const inDlq = await pollUntil(
      'the poison message in the DLQ',
      async () => {
        extraDeliveries += (await receive(queue, 10)).length;
        return (await receive(dlq, 1))[0];
      },
      { timeoutMs: 15_000, intervalMs: 250 },
    );
    expect(extraDeliveries).toBe(0);
    expect(inDlq.Body).toBe('poison');
    expect(inDlq.MessageId).toBe(sent.MessageId);
  });

  it('(f) holds back a group while one of its messages is in flight, not other groups', async () => {
    const queue = await createFifoQueue('groups', { VisibilityTimeout: '10' });
    await send(queue, 'A1', { group: 'group-a' });
    await send(queue, 'A2', { group: 'group-a' });

    const inFlight = await receiveOne(queue);
    expect(inFlight.Body).toBe('A1');

    await send(queue, 'B1', { group: 'group-b' });
    const whileInFlight = await pollUntil(
      'the message of the other group',
      async () => {
        const messages = await receive(queue, 10);
        return messages.length > 0 ? messages : undefined;
      },
      { timeoutMs: 5_000 },
    );
    expect(whileInFlight.map((message) => message.Body)).toEqual(['B1']);

    await remove(queue, inFlight);
    const next = await receiveOne(queue, 5_000);
    expect(next.Body).toBe('A2');
  });
});
