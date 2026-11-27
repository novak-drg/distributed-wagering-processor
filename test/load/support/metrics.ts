import { nearestRank } from './stats.ts';

// What the instances' /metrics tell about one window: counter and histogram differences between a
// scrape before and one after it, summed across the instances.

export interface HistogramDelta {
  /** Upper bounds in seconds, +Inf last. */
  readonly bounds: readonly number[];
  /** Cumulative counts at each bound, summed across instances. */
  readonly cumulative: readonly number[];
  readonly sum: number;
  readonly count: number;
}

/**
 * The smallest bucket bound under which at least q of the observations fall: an upper estimate.
 * The rank is the nearest-rank one of the exact percentiles, ceil(q * count). Infinity when the
 * rank falls above the last finite bound; undefined without observations.
 */
export function bucketQuantile(delta: HistogramDelta, q: number): number | undefined {
  const rank = nearestRank(q, delta.count);
  if (delta.count === 0) {
    return undefined;
  }
  const index = delta.cumulative.findIndex((cumulative) => cumulative >= rank);
  return index < 0 ? Number.POSITIVE_INFINITY : delta.bounds[index];
}
