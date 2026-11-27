import { describe, expect, it } from 'bun:test';
import { GetQueueUrlCommand, QueueDoesNotExist, type SQSClient } from '@aws-sdk/client-sqs';
import { QueueUrls } from './queue-urls.ts';

interface Call {
  readonly queueName: string | undefined;
  readonly abortSignal: unknown;
}

/** A client whose GetQueueUrl answers from `answer`, recording every call. */
function fakeClient(answer: (queueName: string, call: number) => Promise<string | undefined>) {
  const calls: Call[] = [];
  const client = {
    send: async (command: unknown, options?: { abortSignal?: unknown }) => {
      if (!(command instanceof GetQueueUrlCommand)) {
        throw new Error('unexpected command');
      }
      const queueName = command.input.QueueName;
      calls.push({ queueName, abortSignal: options?.abortSignal });
      return { QueueUrl: await answer(queueName ?? '', calls.length), $metadata: {} };
    },
  } as unknown as SQSClient;
  return { client, calls };
}

const url = (queueName: string) => `http://sqs.local/000000000000/${queueName}`;

describe('QueueUrls', () => {
  it('looks a queue up once and answers from the cache afterwards', async () => {
    const { client, calls } = fakeClient(async (name) => url(name));
    const queues = new QueueUrls(client);

    expect(await queues.urlOf('a.fifo')).toBe(url('a.fifo'));
    expect(await queues.urlOf('a.fifo')).toBe(url('a.fifo'));
    expect(await queues.urlOf('b.fifo')).toBe(url('b.fifo'));

    expect(calls.map((call) => call.queueName)).toEqual(['a.fifo', 'b.fifo']);
  });

  it('bounds the lookup with an abort signal', async () => {
    const { client, calls } = fakeClient(async (name) => url(name));

    await new QueueUrls(client).urlOf('a.fifo');

    expect(calls[0]?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('shares one lookup between concurrent callers', async () => {
    let release: (value: string) => void = () => {};
    const pending = new Promise<string>((resolve) => {
      release = resolve;
    });
    const { client, calls } = fakeClient(() => pending);
    const queues = new QueueUrls(client);

    const both = Promise.all([queues.urlOf('a.fifo'), queues.urlOf('a.fifo')]);
    release(url('a.fifo'));

    expect(await both).toEqual([url('a.fifo'), url('a.fifo')]);
    expect(calls).toHaveLength(1);
  });

  it('does not cache a failed lookup', async () => {
    const { client, calls } = fakeClient(async (name, call) => {
      if (call === 1) {
        throw new QueueDoesNotExist({ message: 'missing', $metadata: {} });
      }
      return url(name);
    });
    const queues = new QueueUrls(client);

    await expect(queues.urlOf('a.fifo')).rejects.toBeInstanceOf(QueueDoesNotExist);
    expect(await queues.urlOf('a.fifo')).toBe(url('a.fifo'));
    expect(await queues.urlOf('a.fifo')).toBe(url('a.fifo'));
    expect(calls).toHaveLength(2);
  });

  it('refuses an answer without a URL, and asks again next time', async () => {
    const { client, calls } = fakeClient(async (name, call) =>
      call === 1 ? undefined : url(name),
    );
    const queues = new QueueUrls(client);

    await expect(queues.urlOf('a.fifo')).rejects.toThrow('GetQueueUrl returned no URL');
    expect(await queues.urlOf('a.fifo')).toBe(url('a.fifo'));
    expect(calls).toHaveLength(2);
  });
});
