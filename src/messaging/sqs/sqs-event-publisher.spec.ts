import { describe, expect, it } from 'bun:test';
import {
  GetQueueUrlCommand,
  QueueDoesNotExist,
  SendMessageBatchCommand,
  type SendMessageBatchCommandInput,
  type SendMessageBatchResult,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { OutboxMessage } from '../domain/outbox-message.ts';
import { QueueUrls } from './queue-urls.ts';
import { SqsEventPublisher } from './sqs-event-publisher.ts';

const QUEUE_NAME = 'events.fifo';
const QUEUE_URL = `http://sqs.local/000000000000/${QUEUE_NAME}`;
const WALLET_ID = '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e60';

interface BatchCall {
  readonly input: SendMessageBatchCommandInput;
  readonly abortSignal: unknown;
}

/** A client answering GetQueueUrl with QUEUE_URL and SendMessageBatch with `answer`. */
function fakeClient(
  answer: (input: SendMessageBatchCommandInput) => Promise<SendMessageBatchResult>,
) {
  const batches: BatchCall[] = [];
  const client = {
    send: async (command: unknown, options?: { abortSignal?: unknown }) => {
      if (command instanceof GetQueueUrlCommand) {
        return { QueueUrl: QUEUE_URL, $metadata: {} };
      }
      if (command instanceof SendMessageBatchCommand) {
        batches.push({ input: command.input, abortSignal: options?.abortSignal });
        return { ...(await answer(command.input)), $metadata: {} };
      }
      throw new Error('unexpected command');
    },
  } as unknown as SQSClient;
  return { client, batches };
}

/** Accepts every entry. */
const acceptAll = async (input: SendMessageBatchCommandInput): Promise<SendMessageBatchResult> => ({
  Successful: (input.Entries ?? []).map((entry, index) => ({
    Id: entry.Id,
    MessageId: `broker-${index}`,
    MD5OfMessageBody: 'md5',
  })),
  Failed: [],
});

function publisherOver(client: SQSClient): SqsEventPublisher {
  return new SqsEventPublisher(client, new QueueUrls(client), QUEUE_NAME);
}

function message(id: string, payload: Record<string, unknown> = {}) {
  return OutboxMessage.rehydrate({
    id,
    aggregateId: `aggregate-${id}`,
    eventType: 'WagerTransactionProcessed',
    payload: {
      eventId: id,
      eventType: 'WagerTransactionProcessed',
      correlationId: 'corr-1',
      data: { walletId: WALLET_ID },
      ...payload,
    },
    occurredAt: new Date('2026-11-27T10:00:00.000Z'),
    attempts: 0,
  });
}

describe('SqsEventPublisher', () => {
  it('sends one batch to the queue, one entry per message, in order', async () => {
    const { client, batches } = fakeClient(acceptAll);
    const first = message('event-1');

    await publisherOver(client).publish([first, message('event-2'), message('event-3')]);

    expect(batches).toHaveLength(1);
    expect(batches[0]?.input.QueueUrl).toBe(QUEUE_URL);
    expect(batches[0]?.input.Entries?.map((entry) => entry.Id)).toEqual([
      'event-1',
      'event-2',
      'event-3',
    ]);
    expect(batches[0]?.input.Entries?.[0]).toEqual({
      Id: 'event-1',
      MessageBody: JSON.stringify(first.payload),
      MessageGroupId: WALLET_ID,
      MessageDeduplicationId: 'event-1',
      MessageAttributes: {
        eventType: { DataType: 'String', StringValue: 'WagerTransactionProcessed' },
        correlationId: { DataType: 'String', StringValue: 'corr-1' },
      },
    });
  });

  it('bounds the call with an abort signal', async () => {
    const { client, batches } = fakeClient(acceptAll);

    await publisherOver(client).publish([message('event-1')]);

    expect(batches[0]?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('escapes the characters SQS refuses in the body', async () => {
    const { client, batches } = fakeClient(acceptAll);
    const payload = { data: { walletId: WALLET_ID, roundId: 'r\u{FFFF}\u{FFFE}' } };

    await publisherOver(client).publish([message('event-1', payload)]);

    const body = batches[0]?.input.Entries?.[0]?.MessageBody ?? '';
    expect(body).not.toMatch(/[\u{FFFE}\u{FFFF}]/u);
    expect(JSON.parse(body).data.roundId).toBe('r\u{FFFF}\u{FFFE}');
  });

  it.each([
    ['no data', { data: undefined }],
    ['data that is not an object', { data: 'wallet' }],
    ['no walletId', { data: {} }],
    ['a walletId that is not text', { data: { walletId: 7 } }],
    ['an empty walletId', { data: { walletId: '' } }],
    ['a walletId SQS refuses as group id', { data: { walletId: 'has spaces' } }],
    ['a walletId above 128 characters', { data: { walletId: 'w'.repeat(129) } }],
  ])('groups by the aggregate id when the payload has %s', async (_label, payload) => {
    const { client, batches } = fakeClient(acceptAll);

    await publisherOver(client).publish([message('event-1', payload)]);

    expect(batches[0]?.input.Entries?.[0]?.MessageGroupId).toBe('aggregate-event-1');
  });

  it.each([
    ['missing', { correlationId: undefined }],
    ['not text', { correlationId: 12 }],
    ['empty', { correlationId: '' }],
    ['outside the correlationId rule', { correlationId: 'line\nbreak' }],
  ])('leaves the correlationId attribute out when it is %s', async (_label, payload) => {
    const { client, batches } = fakeClient(acceptAll);

    await publisherOver(client).publish([message('event-1', payload)]);

    expect(batches[0]?.input.Entries?.[0]?.MessageAttributes).toEqual({
      eventType: { DataType: 'String', StringValue: 'WagerTransactionProcessed' },
    });
  });

  it('answers the accepted ids as published', async () => {
    const { client } = fakeClient(acceptAll);

    const result = await publisherOver(client).publish([message('event-1'), message('event-2')]);

    expect(result.published).toEqual(new Set(['event-1', 'event-2']));
    expect(result.failed).toEqual(new Map());
  });

  it('answers each refused id with its code and the others as published', async () => {
    const { client } = fakeClient(async () => ({
      Successful: [{ Id: 'event-1', MessageId: 'm1', MD5OfMessageBody: 'md5' }],
      Failed: [
        { Id: 'event-2', SenderFault: true, Code: 'InvalidMessageContents', Message: 'detail' },
        { Id: 'event-3', SenderFault: false, Code: undefined },
        { Id: 'event-4', SenderFault: false, Code: 'not a token' },
      ],
    }));

    const result = await publisherOver(client).publish(
      ['event-1', 'event-2', 'event-3', 'event-4'].map((id) => message(id)),
    );

    expect(result.published).toEqual(new Set(['event-1']));
    expect(result.failed).toEqual(
      new Map([
        ['event-2', 'InvalidMessageContents'],
        ['event-3', 'UNKNOWN_ERROR'],
        ['event-4', 'UNKNOWN_ERROR'],
      ]),
    );
  });

  it('counts an id in neither list as failed with MISSING_RESULT, and ignores ids it did not send', async () => {
    const { client } = fakeClient(async () => ({
      Successful: [
        { Id: 'event-1', MessageId: 'm1', MD5OfMessageBody: 'md5' },
        { Id: 'other', MessageId: 'm2', MD5OfMessageBody: 'md5' },
      ],
      Failed: [{ Id: 'stranger', SenderFault: true, Code: 'InternalError' }],
    }));

    const result = await publisherOver(client).publish([message('event-1'), message('event-2')]);

    expect(result.published).toEqual(new Set(['event-1']));
    expect(result.failed).toEqual(new Map([['event-2', 'MISSING_RESULT']]));
  });

  it('answers an id both accepted and refused as failed', async () => {
    const { client } = fakeClient(async () => ({
      Successful: [{ Id: 'event-1', MessageId: 'm1', MD5OfMessageBody: 'md5' }],
      Failed: [{ Id: 'event-1', SenderFault: false, Code: 'InternalError' }],
    }));

    const result = await publisherOver(client).publish([message('event-1')]);

    expect(result.published).toEqual(new Set());
    expect(result.failed).toEqual(new Map([['event-1', 'InternalError']]));
  });

  it('treats absent result lists as nothing accepted', async () => {
    const { client } = fakeClient(async () => ({ Successful: undefined, Failed: undefined }));

    const result = await publisherOver(client).publish([message('event-1')]);

    expect(result.failed).toEqual(new Map([['event-1', 'MISSING_RESULT']]));
  });

  it('rejects with the error of a call that failed as a whole', async () => {
    const error = new QueueDoesNotExist({ message: 'missing', $metadata: {} });
    const { client } = fakeClient(async () => {
      throw error;
    });

    await expect(publisherOver(client).publish([message('event-1')])).rejects.toBe(error);
  });

  it('sends nothing for an empty list', async () => {
    const { client, batches } = fakeClient(acceptAll);

    const result = await publisherOver(client).publish([]);

    expect(batches).toEqual([]);
    expect(result.published.size + result.failed.size).toBe(0);
  });

  it('refuses more than 10 messages before calling SQS', async () => {
    const { client, batches } = fakeClient(acceptAll);
    const messages = Array.from({ length: 11 }, (_, index) => message(`event-${index}`));

    await expect(publisherOver(client).publish(messages)).rejects.toBeInstanceOf(RangeError);
    expect(batches).toEqual([]);
  });
});
