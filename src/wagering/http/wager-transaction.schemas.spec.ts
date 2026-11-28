import { describe, expect, it } from 'bun:test';
import { IdempotencyKeyRequiredError, RequestValidationError } from '../../http/http-errors.ts';
import { parseWith } from '../../http/validation.ts';
import { Money } from '../../shared/money.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import {
  idempotencyKeySchema,
  isValidProviderPathParam,
  parseIdempotencyKey,
  parseSubmitWagerTransactionBody,
  submitWagerTransactionBodySchema,
  toSubmitWagerTransactionBody,
} from './wager-transaction.schemas.ts';

function validBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    providerId: 'provider-a',
    externalTransactionId: 'transaction-123',
    playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
    walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
    roundId: 'round-987',
    gameId: 'fortune-chimp',
    kind: 'BET',
    money: { amount: '25.00', currency: 'BRL' },
    ...overrides,
  };
}

function detailsOf(run: () => unknown): readonly { field: string; message: string }[] {
  try {
    run();
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return error.details;
    }
    throw error;
  }
  throw new Error('expected a RequestValidationError');
}

/** The message of a key with a character outside the rule, on either channel. */
const KEY_CHARACTERS =
  'must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end';

const TEXT_FIELDS = [
  'providerId',
  'externalTransactionId',
  'playerId',
  'walletId',
  'roundId',
  'gameId',
  'referenceExternalTransactionId',
] as const;

describe('parseSubmitWagerTransactionBody', () => {
  it('parses the example of the challenge into the command fields', () => {
    const command = parseSubmitWagerTransactionBody(validBody());
    expect(command).toEqual({
      providerId: 'provider-a',
      externalTransactionId: 'transaction-123',
      playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
      walletId: '0192f291-27dd-7d3f-8071-5f8685deef37',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: WagerTransactionKind.Bet,
      money: Money.from({ amount: '25.00', currency: 'BRL' }),
    });
    expect(command.money).toBeInstanceOf(Money);
    expect('referenceExternalTransactionId' in command).toBe(false);
  });

  it('keeps a reference when one is sent', () => {
    const command = parseSubmitWagerTransactionBody(
      validBody({ kind: 'WIN', referenceExternalTransactionId: 'transaction-100' }),
    );
    expect(command.kind).toBe(WagerTransactionKind.Win);
    expect(command.referenceExternalTransactionId).toBe('transaction-100');
  });

  it.each(['BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK'])('accepts the kind %p', (kind) => {
    expect(parseSubmitWagerTransactionBody(validBody({ kind })).kind).toBe(
      kind as WagerTransactionKind,
    );
  });

  it.each(['OPENING', 'bet', 'DEPOSIT', '', 1, null])('refuses the kind %p', (kind) => {
    expect(detailsOf(() => parseSubmitWagerTransactionBody(validBody({ kind })))).toEqual([
      { field: 'kind', message: 'must be one of: BET, WIN, LOSS, REFUND, ROLLBACK' },
    ]);
  });

  describe.each(TEXT_FIELDS)('text field %s', (field) => {
    it.each([
      ['empty', ''],
      ['blank', '   '],
      ['101 characters', 'x'.repeat(101)],
      ['a NUL character', 'id\u0000x'],
      ['a lone surrogate', 'id\uD83Dx'],
      ['null', null],
      ['a number', 7],
    ])('refuses %s', (_, value) => {
      const details = detailsOf(() =>
        parseSubmitWagerTransactionBody(validBody({ [field]: value })),
      );
      expect(details.length).toBeGreaterThan(0);
      expect(details.every((detail) => detail.field === field)).toBe(true);
    });

    it('accepts 100 characters', () => {
      const value = 'x'.repeat(100);
      const command = parseSubmitWagerTransactionBody(validBody({ [field]: value }));
      expect((command as unknown as Record<string, unknown>)[field]).toBe(value);
    });
  });

  it.each([
    'providerId',
    'externalTransactionId',
    'playerId',
    'walletId',
    'roundId',
    'gameId',
    'kind',
    'money',
  ])('requires %s', (field) => {
    const body = validBody();
    delete body[field];
    expect(detailsOf(() => parseSubmitWagerTransactionBody(body))).toEqual([
      { field, message: 'is required' },
    ]);
  });

  it('takes walletId as text from outside without checking its UUID format', () => {
    expect(parseSubmitWagerTransactionBody(validBody({ walletId: 'not-a-uuid' })).walletId).toBe(
      'not-a-uuid',
    );
    expect(detailsOf(() => parseSubmitWagerTransactionBody(validBody({ walletId: '  ' })))).toEqual(
      [{ field: 'walletId', message: 'must not be blank' }],
    );
    expect(
      detailsOf(() => parseSubmitWagerTransactionBody(validBody({ walletId: 'w\u0000' }))),
    ).toEqual([
      { field: 'walletId', message: 'must not contain a NUL character or a lone surrogate' },
    ]);
    expect(
      detailsOf(() => parseSubmitWagerTransactionBody(validBody({ walletId: 'x'.repeat(101) }))),
    ).toEqual([{ field: 'walletId', message: 'must have at most 100 characters' }]);
  });

  it.each(['25', '25.5', '-1.00', '1e2', '25.000', 'abc'])(
    'refuses the amount %p on the money field',
    (amount) => {
      const details = detailsOf(() =>
        parseSubmitWagerTransactionBody(validBody({ money: { amount, currency: 'BRL' } })),
      );
      expect(details).toHaveLength(1);
      expect(details[0]?.field).toBe('money');
      expect(details[0]?.message).not.toContain(amount);
    },
  );

  it('refuses an unknown field, such as a misspelled reference', () => {
    expect(
      detailsOf(() =>
        parseSubmitWagerTransactionBody(
          validBody({ kind: 'WIN', referenceExternalTransactionID: 'transaction-100' }),
        ),
      ),
    ).toEqual([{ field: 'referenceExternalTransactionID', message: 'is not an allowed field' }]);
  });

  it('refuses null in place of the optional reference', () => {
    expect(
      detailsOf(() =>
        parseSubmitWagerTransactionBody(validBody({ referenceExternalTransactionId: null })),
      ),
    ).toEqual([{ field: 'referenceExternalTransactionId', message: 'must be a string' }]);
  });

  it.each([[null], [[]], ['text'], [42]])('refuses a body that is not an object: %p', (body) => {
    expect(detailsOf(() => parseSubmitWagerTransactionBody(body))[0]?.field).toBe('body');
  });

  it('never repeats a received value in the messages', () => {
    const secret = 'secret-input-value';
    const details = detailsOf(() =>
      parseSubmitWagerTransactionBody(
        validBody({
          providerId: `${secret}\u0000`,
          kind: secret,
          money: { amount: secret, currency: secret },
          roundId: secret.repeat(10),
        }),
      ),
    );
    expect(JSON.stringify(details)).not.toContain(secret);
  });
});

describe('reuse of the body schema by other entries', () => {
  const withKey = submitWagerTransactionBodySchema.extend({ idempotencyKey: idempotencyKeySchema });

  it('maps a parsed body extended with a key to the command fields only', () => {
    const parsed = parseWith(withKey, { ...validBody(), idempotencyKey: 'provider-a:tx-1' });

    const command = toSubmitWagerTransactionBody(parsed);

    expect(command).toEqual(parseSubmitWagerTransactionBody(validBody()));
    expect('idempotencyKey' in command).toBe(false);
    expect('referenceExternalTransactionId' in command).toBe(false);
  });

  it('keeps a reference when one was parsed', () => {
    const parsed = parseWith(submitWagerTransactionBodySchema, {
      ...validBody({ kind: 'WIN' }),
      referenceExternalTransactionId: 'transaction-100',
    });

    expect(toSubmitWagerTransactionBody(parsed).referenceExternalTransactionId).toBe(
      'transaction-100',
    );
  });

  it('stays strict once extended', () => {
    expect(
      detailsOf(() =>
        parseWith(withKey, { ...validBody(), idempotencyKey: 'provider-a:tx-1', extra: 1 }),
      ),
    ).toEqual([{ field: 'extra', message: 'is not an allowed field' }]);
  });

  it.each([
    ['256 characters', 'x'.repeat(256), 'must have at most 255 characters'],
    ['blank', '  ', 'must not be blank'],
    ['the internal prefix', 'internal:opening:abc', 'must not start with "internal:"'],
    ['a space before it', ' provider-a:transaction-123', KEY_CHARACTERS],
    ['a space after it', 'provider-a:transaction-123 ', KEY_CHARACTERS],
    ['a tab before it', '\tprovider-a:transaction-123', KEY_CHARACTERS],
    ['a tab after it', 'provider-a:transaction-123\t', KEY_CHARACTERS],
    ['a tab inside it', 'provider-a:transaction\t123', KEY_CHARACTERS],
    ['a line feed after it', 'provider-a:transaction-123\n', KEY_CHARACTERS],
    ['a carriage return after it', 'provider-a:transaction-123\r', KEY_CHARACTERS],
    ['a line feed before it', '\nprovider-a:transaction-123', KEY_CHARACTERS],
    ['a vertical tab after it', 'provider-a:transaction-123\v', KEY_CHARACTERS],
    ['a character outside ASCII', 'provider-a:transação-123', KEY_CHARACTERS],
  ])('applies the header rules to the key: refuses %s', (_label, key, message) => {
    expect(
      detailsOf(() => parseWith(withKey, { ...validBody(), idempotencyKey: key }, 'message')),
    ).toContainEqual({ field: 'idempotencyKey', message });
  });

  it('accepts a key with a space inside, as the header does', () => {
    const parsed = parseWith(withKey, { ...validBody(), idempotencyKey: 'provider-a:tx 1' });

    expect(parsed.idempotencyKey).toBe('provider-a:tx 1');
  });
});

describe('idempotencyKeySchema', () => {
  it.each([
    ['provider-a:transaction-123', true],
    ['!', true],
    ['~', true],
    ['!"#$%&\'()*+,-./0123456789:;<=>?@AZ[\\]^_`az{|}~', true],
    ['a b c', true],
    ['a  b', true],
    ['provider-a:tx 1', true],
    ['a\tb', false],
    // "provider-a:tx-à" in UTF-8, read byte by byte from a header.
    ['provider-a:tx-\u00c3\u00a0', false],
    ['provider-a:tx-\u00e0', false],
    ['provider-a:\u{1f600}', false],
    ['\u00a0key\u00a0', false],
    [' provider-a:transaction-123', false],
    ['provider-a:transaction-123 ', false],
    ['\tprovider-a:transaction-123', false],
    ['provider-a:transaction-123\n', false],
    ['provider-a:transaction-123\r', false],
    ['provider-a:transaction-123\v', false],
    ['provider-a:\u007f', false],
    ['  ', false],
  ])('accepts %p: %p', (key, accepted) => {
    expect(idempotencyKeySchema.safeParse(key).success).toBe(accepted);
  });

  it('gives one issue for a blank key, not one per rule', () => {
    const result = idempotencyKeySchema.safeParse('   ');

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['must not be blank']);
  });
});

describe('parseIdempotencyKey', () => {
  it.each(['provider-a:transaction-123', 'k', 'x'.repeat(255), 'a b c'])('accepts %p', (key) => {
    expect(parseIdempotencyKey([key])).toBe(key);
  });

  it.each([[undefined], [[]], [['']]])('requires the header (%p)', (values) => {
    expect(() => parseIdempotencyKey(values)).toThrow(IdempotencyKeyRequiredError);
  });

  it.each([
    ['blank', '   ', 'must not be blank'],
    ['256 characters', 'x'.repeat(256), 'must have at most 255 characters'],
    ['a NUL character', 'key\u0000', 'must not contain a NUL character or a lone surrogate'],
    ['a lone surrogate', 'key\uDC00', 'must not contain a NUL character or a lone surrogate'],
    ['the internal prefix', 'internal:opening:abc', 'must not start with "internal:"'],
    ['a space at an end', ' key', KEY_CHARACTERS],
    ['a tab at an end', 'key\t', KEY_CHARACTERS],
    ['a tab inside', 'a\tb', KEY_CHARACTERS],
    ['a DEL character', 'a\u007fb', KEY_CHARACTERS],
    // "provider-a:tx-à" in UTF-8, read byte by byte: it ends in U+00C3 U+00A0.
    ['a character outside ASCII', 'provider-a:tx-Ã ', KEY_CHARACTERS],
  ])('refuses %s on the Idempotency-Key field', (_, key, message) => {
    expect(detailsOf(() => parseIdempotencyKey([key]))).toContainEqual({
      field: 'Idempotency-Key',
      message,
    });
  });

  it.each([[['a', 'b']], [['same-key', 'same-key']], [['', 'key']]])(
    'refuses a repeated header (%p) without repeating its values',
    (values) => {
      const details = detailsOf(() => parseIdempotencyKey(values));
      expect(details).toEqual([{ field: 'Idempotency-Key', message: 'must be sent once' }]);
      expect(JSON.stringify(details)).not.toContain('same-key');
    },
  );

  it('accepts a key that only contains the word internal elsewhere', () => {
    expect(parseIdempotencyKey(['provider-a:internal:1'])).toBe('provider-a:internal:1');
  });
});

describe('isValidProviderPathParam', () => {
  it.each(['provider-a', 'x'.repeat(100), 'tx 1'])('accepts %p', (value) => {
    expect(isValidProviderPathParam(value)).toBe(true);
  });

  it.each(['', 'x'.repeat(101), 'a\u0000', '\uD800', undefined])('refuses %p', (value) => {
    expect(isValidProviderPathParam(value)).toBe(false);
  });
});
