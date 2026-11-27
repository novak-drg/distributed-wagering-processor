import { describe, expect, test } from 'bun:test';
import { NO_SPREAD, nearestRank, percentile, spread, spreadOfPresent, summarize } from './stats.ts';

const oneToHundred = Float64Array.from({ length: 100 }, (_, index) => index + 1);

describe('percentile', () => {
  test('is the sample of rank ceil(q * n) over 1..100', () => {
    expect(percentile(oneToHundred, 0.5)).toBe(50);
    expect(percentile(oneToHundred, 0.95)).toBe(95);
    expect(percentile(oneToHundred, 0.99)).toBe(99);
    expect(percentile(oneToHundred, 1)).toBe(100);
  });

  test('does not round a rank up through float error', () => {
    // 0.07 * 100 is 7.000000000000001 in floating point.
    expect(nearestRank(0.07, 100)).toBe(7);
    expect(percentile(oneToHundred, 0.07)).toBe(7);
    expect(percentile(oneToHundred, 0.071)).toBe(8);
  });

  test('of one sample is that sample for every quantile', () => {
    const one = Float64Array.of(12.5);
    expect([0.01, 0.5, 0.99, 1].map((q) => percentile(one, q))).toEqual([12.5, 12.5, 12.5, 12.5]);
  });

  test('does not exist without samples', () => {
    expect(percentile(new Float64Array(0), 0.5)).toBeUndefined();
  });

  test('over repeated samples', () => {
    const sorted = Float64Array.of(1, 2, 2, 2, 2, 2, 2, 2, 9, 9);
    expect(percentile(sorted, 0.5)).toBe(2);
    expect(percentile(sorted, 0.8)).toBe(2);
    expect(percentile(sorted, 0.81)).toBe(9);
    expect(percentile(sorted, 0.1)).toBe(1);
  });

  test('refuses a quantile outside (0, 1]', () => {
    expect(() => percentile(oneToHundred, 0)).toThrow(RangeError);
    expect(() => percentile(oneToHundred, 1.01)).toThrow(RangeError);
    expect(() => percentile(new Float64Array(0), Number.NaN)).toThrow(RangeError);
  });
});

describe('summarize', () => {
  test('sorts a copy and reports count, p50, p95, p99, max and mean', () => {
    const samples = Float64Array.from(oneToHundred).reverse();
    expect(summarize(samples)).toEqual({
      count: 100,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
      mean: 50.5,
    });
    expect(samples[0]).toBe(100);
  });

  test('has only the count without samples', () => {
    expect(summarize(new Float64Array(0))).toEqual({ count: 0 });
  });
});

describe('spread', () => {
  test('of an odd number of values: the middle one', () => {
    expect(spread([30, 10, 20])).toEqual({ median: 20, min: 10, max: 30 });
  });

  test('of an even number of values: the mean of the two middle ones', () => {
    expect(spread([40, 10, 30, 20])).toEqual({ median: 25, min: 10, max: 40 });
  });

  test('of one value', () => {
    expect(spread([7])).toEqual({ median: 7, min: 7, max: 7 });
  });

  test('needs a value', () => {
    expect(() => spread([])).toThrow(RangeError);
  });

  test('of the present values leaves out the absent ones', () => {
    expect(spreadOfPresent([undefined, 3, 1])).toEqual({ median: 2, min: 1, max: 3 });
    expect(spreadOfPresent([undefined])).toBe(NO_SPREAD);
  });

  test('of the present values leaves out a number that was not measured (NaN)', () => {
    expect(spreadOfPresent([Number.NaN, 0.5])).toEqual({ median: 0.5, min: 0.5, max: 0.5 });
    expect(spreadOfPresent([Number.NaN])).toBe(NO_SPREAD);
  });
});
