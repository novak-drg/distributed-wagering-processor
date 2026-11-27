import { describe, expect, it } from 'bun:test';
import { z } from 'zod';
import { Money } from '../shared/money.ts';
import { RequestValidationError } from './http-errors.ts';
import {
  externalTextSchema,
  isBoundedStorableText,
  moneySchema,
  parseWith,
  validate,
  zodErrorDetails,
} from './validation.ts';

function validationError(run: () => unknown): RequestValidationError {
  try {
    run();
  } catch (error) {
    if (error instanceof RequestValidationError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a RequestValidationError');
}

const textBody = z.strictObject({ name: externalTextSchema });

describe('externalTextSchema', () => {
  it.each([
    ['a', 'one character'],
    ['x'.repeat(100), '100 characters'],
    ['provider-a', 'a plain id'],
    ['jogador ção 😀', 'non-ASCII text'],
  ])('accepts %p (%s)', (value) => {
    expect(parseWith(textBody, { name: value })).toEqual({ name: value });
  });

  it.each([
    ['', 'must have at least 1 character'],
    ['x'.repeat(101), 'must have at most 100 characters'],
    ['   ', 'must not be blank'],
    ['\t\n', 'must not be blank'],
    ['a\u0000b', 'must not contain a NUL character or a lone surrogate'],
    ['a\uD800b', 'must not contain a NUL character or a lone surrogate'],
  ])('refuses %p with a message about the rule', (value, message) => {
    const error = validationError(() => parseWith(textBody, { name: value }));
    expect(error.details).toContainEqual({ field: 'name', message });
  });

  it.each([
    [123, 'must be a string'],
    [null, 'must be a string'],
    [{}, 'must be a string'],
    [undefined, 'is required'],
  ])('refuses %p that is not a string', (value, message) => {
    const error = validationError(() => parseWith(textBody, { name: value }));
    expect(error.details).toEqual([{ field: 'name', message }]);
  });
});

describe('moneySchema', () => {
  const body = z.strictObject({ money: moneySchema });

  it.each(['25.00', '0.00', '0.01', '99999999999999999.99'])('parses %p into Money', (amount) => {
    const parsed = parseWith(body, { money: { amount, currency: 'BRL' } });
    expect(parsed.money).toBeInstanceOf(Money);
    expect(parsed.money.toJSON()).toEqual({ amount, currency: 'BRL' });
  });

  it.each([
    '25',
    '25.5',
    '25.500',
    '-1.00',
    '+1.00',
    '1e2',
    '1.00e2',
    'NaN',
    'Infinity',
    '',
    ' 25.00',
    '007.00',
  ])('refuses the amount %p on the money field, without repeating it', (amount) => {
    const error = validationError(() => parseWith(body, { money: { amount, currency: 'BRL' } }));
    expect(error.details).toHaveLength(1);
    expect(error.details[0]?.field).toBe('money');
    expect(error.details[0]?.message).toContain('amount');
    if (amount !== '') {
      expect(JSON.stringify(error.details)).not.toContain(JSON.stringify(amount));
    }
  });

  it.each(['brl', 'BR', 'BRLL', 'R$1'])('refuses the currency %p', (currency) => {
    const error = validationError(() => parseWith(body, { money: { amount: '1.00', currency } }));
    expect(error.details).toEqual([
      { field: 'money', message: 'currency must be a 3-letter uppercase ISO-4217 code' },
    ]);
  });

  it('refuses a number amount as a type problem on money.amount', () => {
    const error = validationError(() =>
      parseWith(body, { money: { amount: 25, currency: 'BRL' } }),
    );
    expect(error.details).toEqual([{ field: 'money.amount', message: 'must be a string' }]);
  });

  it('refuses an extra field and a missing field inside money', () => {
    const error = validationError(() =>
      parseWith(body, { money: { amount: '1.00', currency: 'BRL', scale: 2 } }),
    );
    expect(error.details).toEqual([{ field: 'money.scale', message: 'is not an allowed field' }]);
    const missing = validationError(() => parseWith(body, { money: { amount: '1.00' } }));
    expect(missing.details).toEqual([{ field: 'money.currency', message: 'is required' }]);
  });

  it('refuses null and a string in place of the object', () => {
    expect(validationError(() => parseWith(body, { money: null })).details).toEqual([
      { field: 'money', message: 'must be an object' },
    ]);
    expect(validationError(() => parseWith(body, { money: '25.00 BRL' })).details).toEqual([
      { field: 'money', message: 'must be an object' },
    ]);
  });
});

describe('parseWith', () => {
  const schema = z.strictObject({
    kind: z.enum(['BET', 'WIN']),
    note: externalTextSchema.optional(),
  });

  it('reports every problem with its field', () => {
    const error = validationError(() =>
      parseWith(schema, { kind: 'OPENING', note: null, extra: 1 }),
    );
    expect(error.details).toEqual([
      { field: 'kind', message: 'must be one of: BET, WIN' },
      { field: 'note', message: 'must be a string' },
      { field: 'extra', message: 'is not an allowed field' },
    ]);
  });

  it('names the root when the whole value is wrong', () => {
    expect(validationError(() => parseWith(schema, 'text')).details).toEqual([
      { field: 'body', message: 'must be an object' },
    ]);
    expect(validationError(() => parseWith(schema, undefined, 'query')).details).toEqual([
      { field: 'query', message: 'is required' },
    ]);
  });

  it('does not echo an unknown key that does not look like a field name', () => {
    const key = `bad key <${'x'.repeat(200)}>`;
    const error = validationError(() => parseWith(schema, { kind: 'BET', [key]: 1 }));
    expect(error.details).toEqual([{ field: 'body', message: 'has a field that is not allowed' }]);
  });

  it('echoes an unknown field name of up to 100 characters, and no longer one', () => {
    const longest = 'k'.repeat(100);
    const tooLong = 'k'.repeat(101);

    expect(validationError(() => parseWith(schema, { kind: 'BET', [longest]: 1 })).details).toEqual(
      [{ field: longest, message: 'is not an allowed field' }],
    );
    const error = validationError(() => parseWith(schema, { kind: 'BET', [tooLong]: 1 }));
    expect(error.details).toEqual([{ field: 'body', message: 'has a field that is not allowed' }]);
    expect(JSON.stringify(error.details)).not.toContain(tooLong);
  });

  it('never repeats a received value in any message', () => {
    const secret = 'secret-value-123';
    const error = validationError(() =>
      parseWith(schema, { kind: secret, note: `${secret}\u0000` }),
    );
    expect(JSON.stringify(error.details)).not.toContain(secret);
  });

  it('returns the parsed value when valid, leaving an absent optional field absent', () => {
    expect(parseWith(schema, { kind: 'WIN' })).toEqual({ kind: 'WIN' });
  });
});

describe('validate', () => {
  const schema = z.strictObject({
    kind: z.enum(['BET', 'WIN']),
    note: externalTextSchema.optional(),
  });

  it('returns the parsed value when valid', () => {
    expect(validate(schema, { kind: 'WIN' })).toEqual({ success: true, data: { kind: 'WIN' } });
  });

  it('returns the same details parseWith throws, without throwing', () => {
    const value = { kind: 'OPENING', note: null, extra: 1 };

    const result = validate(schema, value);

    expect(result).toEqual({
      success: false,
      details: validationError(() => parseWith(schema, value)).details,
    });
    expect(result.success === false && result.details).toEqual([
      { field: 'kind', message: 'must be one of: BET, WIN' },
      { field: 'note', message: 'must be a string' },
      { field: 'extra', message: 'is not an allowed field' },
    ]);
  });

  it('names the given root, or body by default, when the whole value is wrong', () => {
    expect(validate(schema, 'text')).toEqual({
      success: false,
      details: [{ field: 'body', message: 'must be an object' }],
    });
    expect(validate(schema, undefined, 'message')).toEqual({
      success: false,
      details: [{ field: 'message', message: 'is required' }],
    });
  });

  it('never repeats a received value in any message', () => {
    const secret = 'secret-value-456';
    const result = validate(schema, { kind: secret, note: `${secret}\u0000` });

    expect(result.success).toBe(false);
    expect(JSON.stringify(result)).not.toContain(secret);
  });
});

describe('zodErrorDetails', () => {
  it('rebuilds messages from the kind of problem instead of trusting zod defaults', () => {
    const schema = z.strictObject({
      kind: z.enum(['BET']),
      name: z.string().max(2),
      note: z.string().refine(() => false, 'secret-value-123'),
    });
    const result = schema.safeParse({ kind: 'X', name: 'abc', note: 'n', other: 1 });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(zodErrorDetails(result.error)).toEqual([
        { field: 'kind', message: 'must be one of: BET' },
        { field: 'name', message: 'must have at most 2 characters' },
        { field: 'note', message: 'is invalid' },
        { field: 'other', message: 'is not an allowed field' },
      ]);
    }
  });
});

describe('isBoundedStorableText', () => {
  it('accepts storable text within the bounds', () => {
    expect(isBoundedStorableText('a', 100)).toBe(true);
    expect(isBoundedStorableText('x'.repeat(100), 100)).toBe(true);
  });

  it.each([
    ['', 100],
    ['x'.repeat(101), 100],
    ['a\u0000', 100],
    ['\uDC00', 100],
    [42, 100],
  ])('refuses %p', (value, max) => {
    expect(isBoundedStorableText(value, max)).toBe(false);
  });
});
