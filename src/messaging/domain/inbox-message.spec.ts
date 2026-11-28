import { describe, expect, it } from 'bun:test';
import { InvalidMessageStateError } from '../../shared/errors.ts';
import { InboxMessage } from './inbox-message.ts';

const receivedAt = new Date('2026-11-26T10:00:00.000Z');
const processedAt = new Date('2026-11-26T10:00:05.000Z');

const props = {
  messageId: 'message-1',
  consumerName: 'wager-consumer',
  payloadHash: 'hash-1',
  receivedAt,
};

describe('InboxMessage construction', () => {
  it('is built only through its factories: the private constructor is checked by the compiler, not at run time', () => {
    // Never called: `bun run typecheck` fails when the constructor stops being private.
    const construct = () =>
      // @ts-expect-error the constructor is private, so only receive and rehydrate build one
      new InboxMessage('message-1', 'wager-consumer', 'hash-1', receivedAt);
    void construct;
  });
});

describe('InboxMessage.receive', () => {
  it('creates a message that is not processed yet', () => {
    const message = InboxMessage.receive(props);

    expect(message.messageId).toBe('message-1');
    expect(message.consumerName).toBe('wager-consumer');
    expect(message.payloadHash).toBe('hash-1');
    expect(message.receivedAt).toEqual(receivedAt);
    expect(message.processedAt).toBeUndefined();
    expect(message.isProcessed()).toBe(false);
  });

  it.each([
    ['messageId', { ...props, messageId: '' }],
    ['consumerName', { ...props, consumerName: '' }],
    ['payloadHash', { ...props, payloadHash: '' }],
  ])('rejects an empty %s', (_field, invalid) => {
    expect(() => InboxMessage.receive(invalid)).toThrow(InvalidMessageStateError);
  });

  it.each([
    ['messageId', { ...props, messageId: '   ' }],
    ['consumerName', { ...props, consumerName: ' \t' }],
    ['payloadHash', { ...props, payloadHash: '\n' }],
  ])('rejects a whitespace-only %s', (_field, invalid) => {
    expect(() => InboxMessage.receive(invalid)).toThrow(InvalidMessageStateError);
  });

  it('keeps its own copy of receivedAt and returns copies', () => {
    const date = new Date(receivedAt);
    const message = InboxMessage.receive({ ...props, receivedAt: date });

    date.setTime(0);
    expect(message.receivedAt).toEqual(receivedAt);

    message.receivedAt.setTime(0);
    expect(message.receivedAt).toEqual(receivedAt);
  });
});

describe('InboxMessage.rehydrate', () => {
  it('rebuilds a processed message', () => {
    const message = InboxMessage.rehydrate({ ...props, processedAt });

    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(processedAt);
  });

  it('rebuilds a message that is not processed', () => {
    const message = InboxMessage.rehydrate(props);

    expect(message.isProcessed()).toBe(false);
    expect(message.processedAt).toBeUndefined();
  });

  it('does not validate persisted state', () => {
    const message = InboxMessage.rehydrate({ ...props, messageId: '' });

    expect(message.messageId).toBe('');
  });
});

describe('InboxMessage.markProcessed', () => {
  it('keeps its own copy of the date passed in and returns copies', () => {
    const message = InboxMessage.receive(props);
    const at = new Date(processedAt);

    message.markProcessed(at);
    at.setTime(0);
    expect(message.processedAt).toEqual(processedAt);

    message.processedAt?.setTime(0);
    expect(message.processedAt).toEqual(processedAt);
  });

  it('rehydrate keeps its own copy of the dates in the state', () => {
    const received = new Date(receivedAt);
    const processed = new Date(processedAt);
    const message = InboxMessage.rehydrate({
      ...props,
      receivedAt: received,
      processedAt: processed,
    });

    received.setTime(0);
    processed.setTime(0);

    expect(message.receivedAt).toEqual(receivedAt);
    expect(message.processedAt).toEqual(processedAt);
  });

  it('records when the message was processed', () => {
    const message = InboxMessage.receive(props);

    message.markProcessed(processedAt);

    expect(message.isProcessed()).toBe(true);
    expect(message.processedAt).toEqual(processedAt);
  });

  it('refuses a second call and keeps the first instant', () => {
    const message = InboxMessage.receive(props);
    message.markProcessed(processedAt);

    expect(() => message.markProcessed(new Date('2026-11-26T11:00:00.000Z'))).toThrow(
      InvalidMessageStateError,
    );
    expect(message.processedAt).toEqual(processedAt);
  });

  it('refuses a message rehydrated as processed', () => {
    const message = InboxMessage.rehydrate({ ...props, processedAt });

    expect(() => message.markProcessed(new Date('2026-11-26T11:00:00.000Z'))).toThrow(
      InvalidMessageStateError,
    );
    expect(message.processedAt).toEqual(processedAt);
  });
});
