import { describe, expect, it } from 'bun:test';
import { toSqsMessageBody } from './sqs-message-body.ts';

// The characters SQS accepts in a message body.
const SQS_BODY = /^[\t\n\r\u{20}-\u{D7FF}\u{E000}-\u{FFFD}\u{10000}-\u{10FFFF}]*$/u;

describe('toSqsMessageBody', () => {
  it('is the JSON of the payload when nothing needs escaping', () => {
    const payload = {
      eventId: 'event-1',
      data: {
        walletId: 'wallet-1',
        money: { amount: '25.00', currency: 'BRL' },
        note: 'say "hi" — ação \u{1F412}',
      },
    };

    expect(toSqsMessageBody(payload)).toBe(JSON.stringify(payload));
  });

  it('escapes U+FFFE and U+FFFF and parses back to the same payload', () => {
    const payload = { data: { roundId: 'a\u{FFFE}b\u{FFFF}c', gameId: '\u{FFFF}\u{FFFF}' } };

    const body = toSqsMessageBody(payload);

    expect(body).not.toContain('\u{FFFE}');
    expect(body).not.toContain('\u{FFFF}');
    expect(body).toBe('{"data":{"roundId":"a\\ufffeb\\uffffc","gameId":"\\uffff\\uffff"}}');
    expect(JSON.parse(body)).toStrictEqual(payload);
  });

  it('leaves only characters SQS accepts, and every value comes back unchanged', () => {
    const payload = {
      control: '\u{1}\u{1F}\t\n\r',
      loneSurrogate: '\u{D800}',
      edges: '\u{D7FF}\u{E000}\u{FFFD}\u{FFFE}\u{FFFF}',
      astral: '\u{10000}\u{10FFFF}',
      quotes: 'say "hi" \\ back',
    };

    const body = toSqsMessageBody(payload);

    expect(body).toMatch(SQS_BODY);
    expect(JSON.parse(body)).toStrictEqual(payload);
  });
});
