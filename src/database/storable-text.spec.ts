import { describe, expect, it } from 'bun:test';
import { assertTextArgument, isStorableText, storableTextColumn } from './storable-text.ts';

describe('isStorableText', () => {
  it.each([
    ['plain text', 'provider-a:transaction-123'],
    ['the empty string', ''],
    ['blank text', '   '],
    ['accents and right-to-left text', 'ação مرحبا'],
    ['an emoji, a valid surrogate pair', '🐒'],
    ['a valid surrogate pair written as escapes', 'x🐒y'],
    ['the replacement character itself', 'key-�'],
    ['quotes, backslashes and wildcards', "it's \\ %_ ?"],
  ])('accepts %s', (_label, value) => {
    expect(isStorableText(value)).toBe(true);
  });

  it.each([
    ['a NUL in the middle', 'before\u0000after'],
    ['only a NUL', '\u0000'],
    ['a trailing NUL', 'key\u0000'],
    ['a lone high surrogate', 'key-\uD800'],
    ['a lone low surrogate', 'key-\uDFFF'],
    ['a high surrogate at the end of an otherwise valid text', 'abc\uD83D'],
    ['a low surrogate before its high surrogate', '\uDC12\uD83D'],
    ['a valid pair next to a lone surrogate', '🐒\uDC12'],
  ])('refuses %s', (_label, value) => {
    expect(isStorableText(value)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['a boolean', true],
    ['an object', { $ne: null }],
    ['an array of text', ['key']],
    ['a String object', new String('key')],
  ])('refuses %s, which is not a string', (_label, value) => {
    expect(isStorableText(value)).toBe(false);
  });
});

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
