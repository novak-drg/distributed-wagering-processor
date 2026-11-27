// Exact statistics over every sample of one repetition: no histogram, no sampling.

/**
 * ceil(q * n) without the float error of the product: 0.07 * 100 is 7.000000000000001 in binary
 * floating point and would round up to 8. Rounded to 9 decimal places first, which is exact for
 * any sample count this generator can collect.
 */
export function nearestRank(q: number, n: number): number {
  if (!(q > 0 && q <= 1)) {
    throw new RangeError('a quantile must be above 0 and at most 1');
  }
  return Math.max(1, Math.ceil(Math.round(q * n * 1e9) / 1e9));
}

/** Nearest-rank percentile over samples sorted ascending: the sample of rank ceil(q * n). */
export function percentile(sorted: Float64Array, q: number): number | undefined {
  const rank = nearestRank(q, sorted.length);
  return sorted.length === 0 ? undefined : sorted[rank - 1];
}

export interface LatencySummary {
  readonly count: number;
  /** Milliseconds; absent when there is no sample. */
  readonly p50?: number;
  readonly p95?: number;
  readonly p99?: number;
  readonly max?: number;
  readonly mean?: number;
}

/** Count, nearest-rank p50, p95 and p99, max and mean; the input is left unchanged. */
export function summarize(samplesMs: Float64Array): LatencySummary {
  const count = samplesMs.length;
  if (count === 0) {
    return { count };
  }
  // A typed array sorts numerically.
  const sorted = Float64Array.from(samplesMs).sort();
  let total = 0;
  for (const sample of sorted) {
    total += sample;
  }
  return {
    count,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: sorted[count - 1],
    mean: total / count,
  };
}

export interface Spread {
  readonly median: number;
  readonly min: number;
  readonly max: number;
}

/**
 * Median and range of one statistic across repetitions; samples are never pooled. With an even
 * number of values the median is the mean of the two middle ones.
 */
export function spread(values: readonly number[]): Spread {
  if (values.length === 0) {
    throw new RangeError('a spread needs at least one value');
  }
  const sorted = Float64Array.from(values).sort();
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] as number;
  const median = sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] as number) + upper) / 2;
  return { median, min: sorted[0] as number, max: sorted[sorted.length - 1] as number };
}

/** NaN in every field: written as null in report.json. */
export const NO_SPREAD: Spread = { median: Number.NaN, min: Number.NaN, max: Number.NaN };

/** The spread of the values that exist (a finite number); NO_SPREAD when no repetition has one. */
export function spreadOfPresent(values: readonly (number | undefined)[]): Spread {
  const present = values.filter(
    (value): value is number => value !== undefined && Number.isFinite(value),
  );
  return present.length === 0 ? NO_SPREAD : spread(present);
}
