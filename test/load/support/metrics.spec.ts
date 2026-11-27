import { afterAll, describe, expect, test } from 'bun:test';
import { pollUntil } from '../../integration/support/poll.ts';
import { parsePrometheusText } from '../../integration/support/prometheus-text.ts';
import type { LoadInstance } from './instances.ts';
import {
  bucketQuantile,
  counterDelta,
  counterDeltaByLabel,
  type HistogramDelta,
  histogramDelta,
  type MetricsScrape,
  sampleOutboxGauges,
  scrapeAll,
} from './metrics.ts';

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

// ---- scrapes parsed by the strict reader ---------------------------------------------------

const family = (name: string, type: string, samples: readonly string[]): string =>
  [`# HELP ${name} help`, `# TYPE ${name} ${type}`, ...samples].join('\n');

const exposition = (...families: readonly string[]): string =>
  families.length === 0 ? '' : `${families.join('\n')}\n`;

const lockWait = (buckets: readonly [number, number, number], sum: number): string =>
  family('wallet_lock_wait_seconds', 'histogram', [
    `wallet_lock_wait_seconds_bucket{le="0.005"} ${buckets[0]}`,
    `wallet_lock_wait_seconds_bucket{le="0.05"} ${buckets[1]}`,
    `wallet_lock_wait_seconds_bucket{le="+Inf"} ${buckets[2]}`,
    `wallet_lock_wait_seconds_sum ${sum}`,
    `wallet_lock_wait_seconds_count ${buckets[2]}`,
  ]);

const scrape = (...texts: readonly string[]): MetricsScrape => ({
  perInstance: texts.map((text) => parsePrometheusText(text)),
});

// Two instances; the second had observed nothing before the window.
const before = scrape(
  exposition(
    family('transient_failures_total', 'counter', [
      'transient_failures_total{reason="LOCK_TIMEOUT"} 1',
    ]),
    family('duplicate_deliveries_total', 'counter', ['duplicate_deliveries_total 2']),
    lockWait([3, 4, 4], 0.05),
  ),
  exposition(
    family('transient_failures_total', 'counter', []),
    family('duplicate_deliveries_total', 'counter', ['duplicate_deliveries_total 0']),
    family('wallet_lock_wait_seconds', 'histogram', []),
  ),
);
const after = scrape(
  exposition(
    family('transient_failures_total', 'counter', [
      'transient_failures_total{reason="DEADLOCK"} 1',
      'transient_failures_total{reason="LOCK_TIMEOUT"} 3',
    ]),
    family('duplicate_deliveries_total', 'counter', ['duplicate_deliveries_total 5']),
    lockWait([10, 14, 15], 1.05),
  ),
  exposition(
    family('transient_failures_total', 'counter', [
      'transient_failures_total{reason="LOCK_TIMEOUT"} 2',
    ]),
    family('duplicate_deliveries_total', 'counter', ['duplicate_deliveries_total 1']),
    lockWait([1, 2, 2], 0.01),
  ),
);

describe('counterDelta', () => {
  test('sums the difference of one series across instances', () => {
    expect(counterDelta(before, after, 'duplicate_deliveries_total')).toBe(4);
    expect(
      counterDelta(before, after, 'transient_failures_total', { reason: 'LOCK_TIMEOUT' }),
    ).toBe(4);
  });

  test('a series never recorded counts 0, and without labels every series is summed', () => {
    expect(
      counterDelta(before, after, 'transient_failures_total', { reason: 'POOL_EXHAUSTED' }),
    ).toBe(0);
    expect(counterDelta(before, after, 'outbox_events_published_total')).toBe(0);
    expect(counterDelta(before, after, 'transient_failures_total')).toBe(5);
  });

  test('by label: the series that changed, summed across instances', () => {
    expect(counterDeltaByLabel(before, after, 'transient_failures_total', 'reason')).toEqual({
      DEADLOCK: 1,
      LOCK_TIMEOUT: 4,
    });
    expect(counterDeltaByLabel(before, before, 'transient_failures_total', 'reason')).toEqual({});
  });

  test('refuses scrapes of a different number of instances', () => {
    expect(() =>
      counterDelta(before, scrape(exposition()), 'duplicate_deliveries_total'),
    ).toThrow();
  });
});

describe('histogramDelta', () => {
  test('subtracts the cumulative buckets and sums the instances', () => {
    const lock = histogramDelta(before, after, 'wallet_lock_wait_seconds');
    expect(lock.bounds).toEqual([0.005, 0.05, Number.POSITIVE_INFINITY]);
    expect(lock.cumulative).toEqual([8, 12, 13]);
    expect(lock.count).toBe(13);
    expect(lock.sum).toBeCloseTo(1.01, 9);
    expect(bucketQuantile(lock, 0.5)).toBe(0.005);
    expect(bucketQuantile(lock, 0.99)).toBe(Number.POSITIVE_INFINITY);
  });

  test('sums every label set of the histogram', () => {
    const handling = (ack: number, retry: number): string =>
      exposition(
        family('queue_message_handling_seconds', 'histogram', [
          `queue_message_handling_seconds_bucket{disposition="ACK",le="0.01"} ${ack}`,
          `queue_message_handling_seconds_bucket{disposition="ACK",le="+Inf"} ${ack}`,
          `queue_message_handling_seconds_sum{disposition="ACK"} ${ack * 0.002}`,
          `queue_message_handling_seconds_count{disposition="ACK"} ${ack}`,
          `queue_message_handling_seconds_bucket{disposition="RETRY",le="0.01"} 0`,
          `queue_message_handling_seconds_bucket{disposition="RETRY",le="+Inf"} ${retry}`,
          `queue_message_handling_seconds_sum{disposition="RETRY"} ${retry * 0.5}`,
          `queue_message_handling_seconds_count{disposition="RETRY"} ${retry}`,
        ]),
      );
    const handled = histogramDelta(
      scrape(handling(1, 0)),
      scrape(handling(4, 2)),
      'queue_message_handling_seconds',
    );
    expect(handled.bounds).toEqual([0.01, Number.POSITIVE_INFINITY]);
    expect(handled.cumulative).toEqual([3, 5]);
    expect(handled.count).toBe(5);
  });

  test('a histogram nobody observed into has no bound and counts 0', () => {
    expect(histogramDelta(before, after, 'outbox_publish_lag_seconds')).toEqual({
      bounds: [],
      cumulative: [],
      sum: 0,
      count: 0,
    });
  });
});

// ---- GET /metrics of a running process -----------------------------------------------------

describe('scrapeAll and sampleOutboxGauges', () => {
  // A stand-in for an instance: its outbox gauges grow on each scrape, and /broken answers 503.
  let scrapes = 0;
  let withoutGauges = false;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname.startsWith('/broken')) {
        return new Response('unavailable', { status: 503 });
      }
      scrapes += 1;
      const gauges = withoutGauges
        ? [family('outbox_pending_messages', 'gauge', [])]
        : [
            family('outbox_pending_messages', 'gauge', [`outbox_pending_messages ${scrapes * 10}`]),
            family('outbox_oldest_pending_age_seconds', 'gauge', [
              `outbox_oldest_pending_age_seconds ${scrapes / 2}`,
            ]),
          ];
      return new Response(exposition(...gauges), {
        headers: { 'content-type': 'text/plain; version=0.0.4; charset=utf-8' },
      });
    },
  });
  afterAll(() => server.stop(true));

  const instance = (path = ''): LoadInstance => ({
    name: 'fake-instance',
    pid: 0,
    baseUrl: `http://127.0.0.1:${server.port}${path}`,
    logFile: '',
    running: true,
    kill: async () => {},
  });

  test('scrapeAll parses every instance in order and fails on an answer other than 200', async () => {
    scrapes = 0;
    withoutGauges = false;
    const result = await scrapeAll([instance(), instance()]);
    expect(result.perInstance.map((families) => families.map((f) => f.name))).toEqual([
      ['outbox_pending_messages', 'outbox_oldest_pending_age_seconds'],
      ['outbox_pending_messages', 'outbox_oldest_pending_age_seconds'],
    ]);
    await expect(scrapeAll([instance(), instance('/broken')])).rejects.toThrow(
      'GET /metrics answered 503',
    );
  });

  test('reads the gauges every interval until the end of the window, in order', async () => {
    scrapes = 0;
    withoutGauges = false;
    const sampling = sampleOutboxGauges(instance(), {
      startDelayMs: 0,
      endDelayMs: 250,
      intervalMs: 100,
    });
    await pollUntil('three gauge readings', async () => (scrapes >= 3 ? true : undefined), {
      timeoutMs: 5_000,
      intervalMs: 10,
    });
    const { samples, missing } = await sampling.stop();
    expect(missing).toBe(0);
    expect(samples.map(({ pending, oldestAgeSeconds }) => ({ pending, oldestAgeSeconds }))).toEqual(
      [
        { pending: 10, oldestAgeSeconds: 0.5 },
        { pending: 20, oldestAgeSeconds: 1 },
        { pending: 30, oldestAgeSeconds: 1.5 },
      ],
    );
    const at = samples.map((sample) => sample.atMs);
    expect(at[0]).toBeGreaterThanOrEqual(0);
    expect(at).toEqual([...at].sort((left, right) => left - right));
    // Past the end of the window, nothing more is read.
    expect(scrapes).toBe(3);
  });

  test('counts a reading without the gauges as missing, and stops when told to', async () => {
    scrapes = 0;
    withoutGauges = true;
    const sampling = sampleOutboxGauges(instance(), { startDelayMs: 0, intervalMs: 50 });
    await pollUntil('two readings', async () => (scrapes >= 2 ? true : undefined), {
      timeoutMs: 5_000,
      intervalMs: 10,
    });
    const { samples, missing } = await sampling.stop();
    expect(samples).toEqual([]);
    expect(missing).toBe(scrapes);
    const broken = await sampleOutboxGauges(instance('/broken'), {
      startDelayMs: 0,
      intervalMs: 50,
    }).stop();
    expect(broken.samples).toEqual([]);
  });
});
