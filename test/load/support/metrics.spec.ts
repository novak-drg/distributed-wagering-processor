import { describe, expect, test } from 'bun:test';
import { bucketQuantile, type HistogramDelta } from './metrics.ts';

const delta = (cumulative: readonly number[]): HistogramDelta => ({
  bounds: [0.005, 0.05, 0.5, Number.POSITIVE_INFINITY],
  cumulative,
  sum: 0,
  count: cumulative.at(-1) ?? 0,
});

describe('bucketQuantile', () => {
  test('is the first bound whose cumulative count reaches the nearest rank', () => {
    const histogram = delta([50, 90, 99, 100]);
    expect(bucketQuantile(histogram, 0.5)).toBe(0.005);
    expect(bucketQuantile(histogram, 0.9)).toBe(0.05);
    expect(bucketQuantile(histogram, 0.99)).toBe(0.5);
    expect(bucketQuantile(histogram, 1)).toBe(Number.POSITIVE_INFINITY);
  });

  test('at the edge of a bucket the rank falls in that bucket', () => {
    // Rank ceil(0.5 * 100) = 50 is the last observation of the first bucket.
    expect(bucketQuantile(delta([50, 100, 100, 100]), 0.5)).toBe(0.005);
    // Rank 51 is the first of the second.
    expect(bucketQuantile(delta([50, 100, 100, 100]), 0.51)).toBe(0.05);
  });

  test('above the last finite bound it is +Inf', () => {
    expect(bucketQuantile(delta([0, 0, 0, 10]), 0.5)).toBe(Number.POSITIVE_INFINITY);
  });

  test('does not exist without observations', () => {
    expect(bucketQuantile(delta([0, 0, 0, 0]), 0.99)).toBeUndefined();
  });

  test('refuses a quantile outside (0, 1]', () => {
    expect(() => bucketQuantile(delta([1, 1, 1, 1]), 0)).toThrow(RangeError);
  });
});
