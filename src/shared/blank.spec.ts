import { describe, expect, it } from 'bun:test';
import { isBlank } from './blank.ts';

describe('isBlank', () => {
  it.each([[''], [' '], ['   '], ['\t'], ['\n'], [' \t\n ']])('is true for %j', (value) => {
    expect(isBlank(value)).toBe(true);
  });

  it.each([['a'], [' a '], ['0'], ['internal']])('is false for %j', (value) => {
    expect(isBlank(value)).toBe(false);
  });

  it.each([[undefined], [null], [0], [1], [false], [{}], [[]]])(
    'is true for the non-string %p',
    (value) => {
      expect(isBlank(value)).toBe(true);
    },
  );
});
