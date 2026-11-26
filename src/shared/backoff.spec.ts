import { describe, expect, it } from 'bun:test';
import { exponentialBackoffMs } from './backoff.ts';

describe('exponentialBackoffMs', () => {
  it('doubles from 1 second on the first attempt', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(exponentialBackoffMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000, 256_000,
    ]);
  });

  it('caps the delay at 5 minutes', () => {
    expect(exponentialBackoffMs(10)).toBe(300_000);
    expect(exponentialBackoffMs(11)).toBe(300_000);
  });

  it('stays at the cap for huge attempts without overflowing', () => {
    expect(exponentialBackoffMs(10_000)).toBe(300_000);
    expect(exponentialBackoffMs(Number.MAX_SAFE_INTEGER)).toBe(300_000);
  });

  it.each([
    ['zero', 0],
    ['a negative number', -1],
    ['a fraction', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
  ])('rejects %s', (_case, attempt) => {
    expect(() => exponentialBackoffMs(attempt)).toThrow(RangeError);
  });

  it('rejects a non-number at runtime', () => {
    expect(() => exponentialBackoffMs('3' as unknown as number)).toThrow(RangeError);
  });
});
