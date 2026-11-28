import { describe, expect, it } from 'bun:test';
import { validate } from '../../http/validation.ts';
import { Money } from '../../shared/money.ts';
import { wagerTransactionMessageSchema } from './wager-transaction-message.schema.ts';

/** The message of the challenge, section 10, with `changes` merged into it. */
function message(
  changes: Record<string, unknown> = {},
  dataChanges: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    messageId: 'msg-123',
    type: 'WagerTransactionRequested',
    occurredAt: '2026-07-29T15:00:00.000Z',
    data: {
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      idempotencyKey: 'provider-a:transaction-123',
      playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
      walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
      ...dataChanges,
    },
    ...changes,
  };
}

function withoutData(field: string): Record<string, unknown> {
  const value = message();
  const data = { ...(value.data as Record<string, unknown>) };
  delete data[field];
  return { ...value, data };
}

function detailsOf(value: unknown): readonly { field: string; message: string }[] {
  const result = validate(wagerTransactionMessageSchema, value, 'message');
  if (result.success) {
    throw new Error('expected the message to be refused');
  }
  return result.details;
}

describe('wagerTransactionMessageSchema', () => {
  it('accepts the message of the challenge, with money parsed into Money', () => {
    const result = validate(wagerTransactionMessageSchema, message(), 'message');

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.messageId).toBe('msg-123');
      expect(result.data.data.idempotencyKey).toBe('provider-a:transaction-123');
      expect(result.data.data.money).toBeInstanceOf(Money);
      expect(result.data.data.money.toJSON()).toEqual({ amount: '25.00', currency: 'BRL' });
      expect(result.data.data).not.toHaveProperty('referenceExternalTransactionId');
    }
  });

  it('accepts a reference and an occurredAt with an offset', () => {
    const value = message(
      { occurredAt: '2026-07-29T12:00:00.000-03:00' },
      { kind: 'REFUND', referenceExternalTransactionId: 'transaction-100' },
    );

    expect(validate(wagerTransactionMessageSchema, value, 'message').success).toBe(true);
  });

  it('accepts a messageId of 255 characters and refuses one of 256', () => {
    expect(
      validate(wagerTransactionMessageSchema, message({ messageId: 'm'.repeat(255) })).success,
    ).toBe(true);
    expect(detailsOf(message({ messageId: 'm'.repeat(256) }))).toEqual([
      { field: 'messageId', message: 'must have at most 255 characters' },
    ]);
  });

  it('refuses a blank or unstorable messageId', () => {
    expect(detailsOf(message({ messageId: '   ' }))).toEqual([
      { field: 'messageId', message: 'must not be blank' },
    ]);
    expect(detailsOf(message({ messageId: 'msg\u0000' }))).toEqual([
      { field: 'messageId', message: 'must not contain a NUL character or a lone surrogate' },
    ]);
  });

  it('refuses another type', () => {
    expect(detailsOf(message({ type: 'WagerTransactionProcessed' }))).toEqual([
      { field: 'type', message: 'must be one of: WagerTransactionRequested' },
    ]);
  });

  it('refuses an occurredAt that is not an ISO-8601 instant', () => {
    for (const occurredAt of ['2026-07-29 15:00:00', '2026-13-40T15:00:00.000Z', 'yesterday']) {
      expect(detailsOf(message({ occurredAt }))).toEqual([
        { field: 'occurredAt', message: 'has an invalid format' },
      ]);
    }
  });

  it('refuses an unknown field in the envelope and in data', () => {
    expect(detailsOf(message({ extra: 1 }))).toEqual([
      { field: 'extra', message: 'is not an allowed field' },
    ]);
    expect(detailsOf(message({}, { extra: 1 }))).toEqual([
      { field: 'data.extra', message: 'is not an allowed field' },
    ]);
  });

  it('refuses null in place of a field and a missing field', () => {
    expect(detailsOf(message({ data: null }))).toEqual([
      { field: 'data', message: 'must be an object' },
    ]);
    expect(detailsOf(message({}, { roundId: null }))).toEqual([
      { field: 'data.roundId', message: 'must be a string' },
    ]);
    expect(detailsOf(withoutData('providerId'))).toEqual([
      { field: 'data.providerId', message: 'is required' },
    ]);
  });

  it('requires the idempotencyKey in data, with the rules of the header', () => {
    expect(detailsOf(withoutData('idempotencyKey'))).toEqual([
      { field: 'data.idempotencyKey', message: 'is required' },
    ]);
    expect(detailsOf(message({}, { idempotencyKey: 'internal:opening:x' }))).toEqual([
      { field: 'data.idempotencyKey', message: 'must not start with "internal:"' },
    ]);
    for (const idempotencyKey of [
      ' provider-a:transaction-123 ',
      '\tprovider-a:transaction-123',
      'provider-a:transaction\t123',
      'provider-a:transaction-123\n',
      '\rprovider-a:transaction-123',
      'provider-a:transaction-123\v',
      'provider-a:transação-123',
    ]) {
      expect(detailsOf(message({}, { idempotencyKey }))).toEqual([
        {
          field: 'data.idempotencyKey',
          message:
            'must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end',
        },
      ]);
    }
    const spaced = validate(
      wagerTransactionMessageSchema,
      message({}, { idempotencyKey: 'provider-a:transaction 123' }),
      'message',
    );
    expect(spaced.success && spaced.data.data.idempotencyKey).toBe('provider-a:transaction 123');
    expect(detailsOf(message({}, { idempotencyKey: 'k'.repeat(256) }))).toEqual([
      { field: 'data.idempotencyKey', message: 'must have at most 255 characters' },
    ]);
  });

  it('refuses OPENING and money without exactly two decimal places', () => {
    expect(detailsOf(message({}, { kind: 'OPENING' }))[0]?.field).toBe('data.kind');
    expect(detailsOf(message({}, { money: { amount: '25.5', currency: 'BRL' } }))[0]?.field).toBe(
      'data.money',
    );
  });

  it('names the whole message when it is not an object', () => {
    expect(detailsOf(42)).toEqual([{ field: 'message', message: 'must be an object' }]);
  });
});
