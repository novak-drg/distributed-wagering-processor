import { describe, expect, it } from 'bun:test';
import { isCorrelationId } from './correlation-id.ts';

describe('isCorrelationId', () => {
  it.each([
    ['a UUID', '0198b3c0-5c1e-7a4b-9d2e-3f6a1b2c4d5e'],
    ['the allowed punctuation', 'trace.id_1:span-2'],
    ['a single character', 'a'],
    ['the longest id', 'a'.repeat(128)],
  ])('accepts %s', (_label, value) => {
    expect(isCorrelationId(value)).toBe(true);
  });

  it.each([
    ['the empty string', ''],
    ['an id past 128 characters', 'a'.repeat(129)],
    ['a space', 'has spaces'],
    ['braces', '{id}'],
    ['a newline', 'id\n'],
    ['a non-ASCII letter', 'ação'],
  ])('refuses %s', (_label, value) => {
    expect(isCorrelationId(value)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 7],
    ['an array', ['id']],
  ])('refuses %s, which is not a string', (_label, value) => {
    expect(isCorrelationId(value)).toBe(false);
  });
});
