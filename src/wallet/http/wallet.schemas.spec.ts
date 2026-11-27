import { describe, expect, it } from 'bun:test';
import { InvalidCursorError, RequestValidationError } from '../../http/http-errors.ts';
import { encodeLedgerCursor } from '../../http/ledger-cursor.ts';
import { Money } from '../../shared/money.ts';
import { isWalletIdPathParam, parseLedgerQuery, parseOpenWalletBody } from './wallet.schemas.ts';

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

const validBody = (overrides: Record<string, unknown> = {}) => ({
  playerId: '0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1',
  initialBalance: { amount: '1000.00', currency: 'BRL' },
  ...overrides,
});

describe('parseOpenWalletBody', () => {
  it('parses the example of the challenge', () => {
    const command = parseOpenWalletBody(validBody());
    expect(command.playerId).toBe('0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1');
    expect(command.initialBalance).toBeInstanceOf(Money);
    expect(command.initialBalance.toJSON()).toEqual({ amount: '1000.00', currency: 'BRL' });
  });

  it('accepts a zero initial balance', () => {
    const command = parseOpenWalletBody(
      validBody({ initialBalance: { amount: '0.00', currency: 'BRL' } }),
    );
    expect(command.initialBalance.isZero()).toBe(true);
  });

  it.each(['25', '25.5', '-1.00', '1e2', '1000.000', ''])(
    'refuses the initial amount %p on initialBalance',
    (amount) => {
      const details = detailsOf(() =>
        parseOpenWalletBody(validBody({ initialBalance: { amount, currency: 'BRL' } })),
      );
      expect(details).toHaveLength(1);
      expect(details[0]?.field).toBe('initialBalance');
    },
  );

  it.each([
    ['empty', ''],
    ['blank', '  '],
    ['101 characters', 'x'.repeat(101)],
    ['a NUL character', 'p\u0000'],
    ['a lone surrogate', 'p\uD800'],
    ['null', null],
  ])('refuses a playerId that is %s', (_, playerId) => {
    const details = detailsOf(() => parseOpenWalletBody(validBody({ playerId })));
    expect(details.length).toBeGreaterThan(0);
    expect(details.every((detail) => detail.field === 'playerId')).toBe(true);
  });

  it('refuses an unknown field and a missing field', () => {
    expect(detailsOf(() => parseOpenWalletBody(validBody({ currency: 'BRL' })))).toEqual([
      { field: 'currency', message: 'is not an allowed field' },
    ]);
    expect(detailsOf(() => parseOpenWalletBody({ playerId: 'p' }))).toEqual([
      { field: 'initialBalance', message: 'is required' },
    ]);
  });

  it('refuses a body that is not an object', () => {
    expect(detailsOf(() => parseOpenWalletBody(undefined))).toEqual([
      { field: 'body', message: 'is required' },
    ]);
  });
});

describe('isWalletIdPathParam', () => {
  it('accepts a canonical lowercase UUID', () => {
    expect(isWalletIdPathParam('0192f291-27dd-7d3f-8071-5f8685deef37')).toBe(true);
  });

  it.each([
    ['uppercase', '0192F291-27DD-7D3F-8071-5F8685DEEF37'],
    ['without hyphens', '0192f29127dd7d3f80715f8685deef37'],
    ['in braces', '{0192f291-27dd-7d3f-8071-5f8685deef37}'],
    ['with a trailing newline', '0192f291-27dd-7d3f-8071-5f8685deef37\n'],
    ['too short', '0192f291-27dd-7d3f-8071-5f8685deef3'],
    ['not hex', '0192f291-27dd-7d3f-8071-5f8685deefzz'],
    ['empty', ''],
    ['not a string', 42],
  ])('refuses an id that is %s', (_label, value) => {
    expect(isWalletIdPathParam(value)).toBe(false);
  });
});

describe('parseLedgerQuery', () => {
  const WALLET = '0192f291-27dd-7d3f-8071-5f8685deef37';

  it('defaults to 50 items from the start', () => {
    expect(parseLedgerQuery({}, WALLET)).toEqual({ limit: 50 });
  });

  it.each([
    ['1', 1],
    ['50', 50],
    ['200', 200],
  ])('accepts limit %p', (limit, expected) => {
    expect(parseLedgerQuery({ limit }, WALLET)).toEqual({ limit: expected });
  });

  it.each(['0', '201', '-1', '1.5', '1e2', '050', ' 5', '', 'ten', '9999'])(
    'refuses limit %p',
    (limit) => {
      expect(detailsOf(() => parseLedgerQuery({ limit }, WALLET))).toContainEqual({
        field: 'limit',
        message: 'must be a whole number from 1 to 200',
      });
    },
  );

  it('refuses a repeated limit', () => {
    expect(detailsOf(() => parseLedgerQuery({ limit: ['1', '2'] }, WALLET))).toEqual([
      { field: 'limit', message: 'must be a string' },
    ]);
  });

  it('decodes the cursor into the wallet version to continue after', () => {
    expect(
      parseLedgerQuery({ cursor: encodeLedgerCursor(WALLET, 12), limit: '10' }, WALLET),
    ).toEqual({
      limit: 10,
      afterWalletVersion: 12,
    });
  });

  it('answers a cursor issued for another wallet with InvalidCursorError', () => {
    const cursor = encodeLedgerCursor('0192f291-27dd-7d3f-8071-5f8685deef38', 12);
    expect(() => parseLedgerQuery({ cursor }, WALLET)).toThrow(InvalidCursorError);
  });

  it.each([[''], ['not-a-cursor!'], ['A'.repeat(129)], [['a', 'b']]])(
    'answers an invalid cursor (%p) with InvalidCursorError',
    (cursor) => {
      expect(() => parseLedgerQuery({ cursor }, WALLET)).toThrow(InvalidCursorError);
    },
  );

  it('refuses an unknown query parameter', () => {
    expect(detailsOf(() => parseLedgerQuery({ offset: '10' }, WALLET))).toEqual([
      { field: 'offset', message: 'is not an allowed field' },
    ]);
  });

  it('reads a query object without a prototype, as the query parser builds it', () => {
    const query = Object.assign(Object.create(null) as object, { limit: '5' });
    expect(parseLedgerQuery(query, WALLET)).toEqual({ limit: 5 });
  });
});
