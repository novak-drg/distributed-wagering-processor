import { describe, expect, it } from 'bun:test';
import { GetQueueAttributesCommand, type SQSClient } from '@aws-sdk/client-sqs';
import type { QueueUrls } from '../../messaging/sqs/queue-urls.ts';
import { QueueDepthSource } from './queue-depth.source.ts';

type Attributes = Record<string, string | undefined>;

interface Call {
  readonly queueUrl: string | undefined;
  readonly attributeNames: readonly string[] | undefined;
  readonly signal: AbortSignal | undefined;
}

/** Answers GetQueueAttributes with the attributes of each queue URL; records every call. */
function fakeClient(byUrl: Record<string, Attributes>) {
  const calls: Call[] = [];
  const client = {
    send: async (command: unknown, options?: { abortSignal?: AbortSignal }) => {
      if (!(command instanceof GetQueueAttributesCommand)) {
        throw new Error('unexpected command');
      }
      const queueUrl = command.input.QueueUrl;
      calls.push({
        queueUrl,
        attributeNames: command.input.AttributeNames,
        signal: options?.abortSignal,
      });
      return { Attributes: byUrl[queueUrl ?? ''] };
    },
  };
  return { client: client as unknown as SQSClient, calls };
}

const urls = (lookups: string[] = []) =>
  ({
    urlOf: async (name: string) => {
      lookups.push(name);
      return `url/${name}`;
    },
  }) as unknown as QueueUrls;

const counts = (visible: string | undefined, inFlight: string | undefined): Attributes => ({
  ApproximateNumberOfMessages: visible,
  ApproximateNumberOfMessagesNotVisible: inFlight,
});

describe('QueueDepthSource', () => {
  it('reads the visible and in-flight messages of every queue, by name, with the signal', async () => {
    const { client, calls } = fakeClient({
      'url/a.fifo': counts('3', '1'),
      'url/b.fifo': counts('0', '0'),
    });
    const source = new QueueDepthSource(client, urls(), ['a.fifo', 'b.fifo']);
    const signal = new AbortController().signal;

    const readings = await source.read(signal);

    expect(source.source).toBe('sqs');
    expect(readings).toEqual([
      { name: 'sqs_queue_messages', labels: { queue: 'a.fifo', state: 'visible' }, value: 3 },
      { name: 'sqs_queue_messages', labels: { queue: 'a.fifo', state: 'in_flight' }, value: 1 },
      { name: 'sqs_queue_messages', labels: { queue: 'b.fifo', state: 'visible' }, value: 0 },
      { name: 'sqs_queue_messages', labels: { queue: 'b.fifo', state: 'in_flight' }, value: 0 },
    ]);
    expect(calls).toEqual([
      {
        queueUrl: 'url/a.fifo',
        attributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        signal,
      },
      {
        queueUrl: 'url/b.fifo',
        attributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
        signal,
      },
    ]);
  });

  it('reads a queue named twice once', async () => {
    const lookups: string[] = [];
    const { client, calls } = fakeClient({ 'url/a.fifo': counts('2', '0') });
    const source = new QueueDepthSource(client, urls(lookups), ['a.fifo', 'a.fifo']);

    const readings = await source.read(new AbortController().signal);

    expect(readings).toHaveLength(2);
    expect(calls).toHaveLength(1);
    expect(lookups).toEqual(['a.fifo']);
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['negative', '-1'],
    ['not an integer', '1.5'],
    ['in exponent form', '1e3'],
    ['padded', ' 4'],
    ['not a number', 'many'],
    ['past the safe integers', '9007199254740993'],
  ])('rejects the read when a count is %s', async (_case, value) => {
    for (const attributes of [counts(value, '0'), counts('0', value)]) {
      const { client } = fakeClient({ 'url/a.fifo': attributes, 'url/b.fifo': counts('1', '1') });
      const source = new QueueDepthSource(client, urls(), ['a.fifo', 'b.fifo']);

      await expect(source.read(new AbortController().signal)).rejects.toThrow('is not a count');
    }
  });

  it('rejects the read when a queue URL cannot be looked up', async () => {
    const { client, calls } = fakeClient({});
    const failingUrls = {
      urlOf: async () => {
        throw new Error('lookup failed');
      },
    } as unknown as QueueUrls;
    const source = new QueueDepthSource(client, failingUrls, ['a.fifo']);

    await expect(source.read(new AbortController().signal)).rejects.toThrow('lookup failed');
    expect(calls).toEqual([]);
  });

  it('rejects the read when the queue answers no attributes', async () => {
    const { client } = fakeClient({});
    const source = new QueueDepthSource(client, urls(), ['a.fifo']);

    await expect(source.read(new AbortController().signal)).rejects.toThrow('is not a count');
  });
});
