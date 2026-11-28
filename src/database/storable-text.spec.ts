import { describe, expect, it } from 'bun:test';
import { assertTextArgument, storableTextColumn } from './storable-text.ts';

describe('assertTextArgument', () => {
  it('accepts any string, storable or not', () => {
    expect(() => assertTextArgument('key', 'idempotencyKey')).not.toThrow();
    expect(() => assertTextArgument('', 'idempotencyKey')).not.toThrow();
    expect(() => assertTextArgument('a\u0000b', 'idempotencyKey')).not.toThrow();
  });

  it.each([
    ['an operator object', { $ne: null }],
    ['an array', ['secret-key']],
    ['null', null],
    ['undefined', undefined],
    ['a number', 7],
    ['a boolean', false],
  ])('throws TypeError for %s, naming the argument but not the value', (_label, value) => {
    let thrown: unknown;
    try {
      assertTextArgument(value, 'idempotencyKey');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TypeError);
    expect((thrown as TypeError).message).toBe('idempotencyKey must be a string');
  });
});

describe('storableTextColumn', () => {
  it('returns a storable value as it is', () => {
    expect(storableTextColumn('player-1', 'wallets.player_id')).toBe('player-1');
    expect(storableTextColumn('', 'wallets.player_id')).toBe('');
  });

  it.each([
    ['a NUL', 'secret\u0000value'],
    ['a lone high surrogate', 'secret\uD800value'],
    ['a lone low surrogate', 'secret\uDC00value'],
  ])('throws for %s, naming the column but not the value', (_label, value) => {
    let thrown: unknown;
    try {
      storableTextColumn(value, 'wallets.player_id');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('wallets.player_id');
    expect((thrown as Error).message).not.toContain('secret');
    expect((thrown as Error).message).not.toContain('value');
  });
});
