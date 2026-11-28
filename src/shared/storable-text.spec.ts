import { describe, expect, it } from 'bun:test';
import { isStorableText } from './storable-text.ts';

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
