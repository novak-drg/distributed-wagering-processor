import { describe, expect, it } from 'bun:test';
import { InboxMessage } from '../../domain/inbox-message.ts';
import { inboxMessageFromRow, inboxMessageToRow } from './inbox-message.mapper.ts';
import type { InboxMessageRow } from './inbox-message.record.ts';

const HASH = 'a'.repeat(64);

function inboxRow(overrides: Partial<InboxMessageRow> = {}): InboxMessageRow {
  return {
    consumerName: 'wager-consumer',
    messageId: 'msg-123',
    payloadHash: HASH,
    receivedAt: new Date('2026-11-26T10:11:12.345Z'),
    processedAt: null,
    ...overrides,
  };
}

describe('inboxMessageFromRow', () => {
  it('rebuilds every field of an unprocessed message, NULL processed_at as undefined', () => {
    const message = inboxMessageFromRow(inboxRow());

    expect(message).toBeInstanceOf(InboxMessage);
    expect(message.consumerName).toBe('wager-consumer');
    expect(message.messageId).toBe('msg-123');
    expect(message.payloadHash).toBe(HASH);
    expect(message.receivedAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
    expect(message.processedAt).toBeUndefined();
    expect(message.isProcessed()).toBe(false);
  });

  it('rebuilds a processed message', () => {
    const message = inboxMessageFromRow(
      inboxRow({ processedAt: new Date('2026-11-26T10:11:13.001Z') }),
    );

    expect(message.processedAt?.toISOString()).toBe('2026-11-26T10:11:13.001Z');
    expect(message.isProcessed()).toBe(true);
  });

  it('keeps no reference to the dates of the row', () => {
    const row = inboxRow({ processedAt: new Date('2026-11-26T10:11:13.001Z') });
    const message = inboxMessageFromRow(row);

    row.receivedAt.setTime(0);
    row.processedAt?.setTime(0);

    expect(message.receivedAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
    expect(message.processedAt?.toISOString()).toBe('2026-11-26T10:11:13.001Z');
  });

  it('trusts the stored state instead of revalidating it', () => {
    // A blank messageId would be refused by InboxMessage.receive; rehydrate rebuilds it as stored.
    const message = inboxMessageFromRow(inboxRow({ messageId: ' ' }));

    expect(message.messageId).toBe(' ');
  });
});

describe('inboxMessageToRow', () => {
  it('writes every field of a received message, undefined processedAt as NULL', () => {
    const message = InboxMessage.receive({
      consumerName: 'wager-consumer',
      messageId: 'msg-123',
      payloadHash: HASH,
      receivedAt: new Date('2026-11-26T10:11:12.345Z'),
    });

    expect(inboxMessageToRow(message)).toEqual(inboxRow());
  });

  it('writes processedAt once the message is processed', () => {
    const message = inboxMessageFromRow(inboxRow());
    message.markProcessed(new Date('2026-11-26T10:11:13.001Z'));

    expect(inboxMessageToRow(message).processedAt?.toISOString()).toBe('2026-11-26T10:11:13.001Z');
  });

  it.each([
    ['unprocessed', inboxRow()],
    ['processed', inboxRow({ processedAt: new Date('2026-11-26T10:11:13.001Z') })],
  ])('round-trips a %s row unchanged', (_label, row) => {
    expect(inboxMessageToRow(inboxMessageFromRow(row))).toStrictEqual(row);
  });

  const UNSTORABLE = [
    ['a NUL', 'secret-key\u0000x'],
    ['a lone high surrogate', 'secret-key\uD800x'],
    ['a lone low surrogate', 'secret-key\uDC00x'],
  ] as const;

  describe.each([
    ['consumerName', 'inbox_messages.consumer_name'],
    ['messageId', 'inbox_messages.message_id'],
  ] as const)('a %s the column would not keep', (field, column) => {
    it.each(UNSTORABLE)('is refused when it has %s, without repeating it', (_label, text) => {
      const message = inboxMessageFromRow(inboxRow({ [field]: text }));

      let thrown: unknown;
      try {
        inboxMessageToRow(message);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain(column);
      expect((thrown as Error).message).not.toContain('secret-key');
    });
  });
});
