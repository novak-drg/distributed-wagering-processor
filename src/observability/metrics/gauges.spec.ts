import { describe, expect, it } from 'bun:test';
import { COUNTERS, HISTOGRAMS } from '../../platform/metric-catalog.ts';
import { GAUGES, METRICS_SOURCE_UP_HELP } from './gauges.ts';

// The naming rules of the Prometheus data model and its conventions, as the metric catalog's tests
// apply them to the counters and histograms.
const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
// Units a name must not abbreviate, and time units other than the base one, seconds.
const ABBREVIATED_UNITS = new Set(['s', 'ms', 'us', 'ns', 'sec', 'b', 'kb', 'mb', 'gb', 'm', 'h']);
const NON_BASE_TIME_UNITS =
  /(?:^|_)(?:milliseconds|microseconds|nanoseconds|minutes|hours|days)(?:_|$)/;
// Suffixes the format gives to counters, histograms and summaries.
const RESERVED_SUFFIXES = ['_total', '_bucket', '_sum', '_count', '_created'];

const gauges: [string, string][] = [
  ...Object.entries(GAUGES).map(([name, { help }]): [string, string] => [name, help]),
  ['metrics_source_up', METRICS_SOURCE_UP_HELP],
];

describe('the gauge catalog', () => {
  it('has the four gauges read at scrape time', () => {
    expect(Object.keys(GAUGES)).toEqual([
      'outbox_pending_messages',
      'outbox_oldest_pending_age_seconds',
      'wager_transactions_pending_reference',
      'sqs_queue_messages',
    ]);
  });

  it.each(gauges)('names %s as the data model allows, in lower snake case', (name) => {
    expect(name).toMatch(METRIC_NAME);
    expect(name).toBe(name.toLowerCase());
    // A colon is left to recording rules.
    expect(name).not.toContain(':');
  });

  it.each(gauges)('names %s without a reserved suffix or its type', (name) => {
    for (const suffix of RESERVED_SUFFIXES) {
      expect(name.endsWith(suffix)).toBe(false);
    }
    expect(name.split('_')).not.toContain('gauge');
  });

  it.each(gauges)('names %s in base units, none abbreviated', (name) => {
    for (const part of name.split('_')) {
      expect(ABBREVIATED_UNITS.has(part)).toBe(false);
    }
    expect(name).not.toMatch(NON_BASE_TIME_UNITS);
  });

  it('ends the one gauge of a duration in _seconds', () => {
    expect(gauges.map(([name]) => name).filter((name) => name.includes('_age'))).toEqual([
      'outbox_oldest_pending_age_seconds',
    ]);
  });

  it.each(gauges)('gives %s a one-line HELP that says how instances add up', (_name, help) => {
    expect(help.trim()).not.toBe('');
    expect(help).not.toContain('\n');
    expect(help).toMatch(/Global: .*aggregate with max, not sum\.$|Per instance\.$/);
  });

  it('writes no sample name of a counter or histogram as a gauge', () => {
    const written = [
      ...Object.keys(COUNTERS),
      ...Object.keys(HISTOGRAMS).flatMap((name) => [
        name,
        `${name}_bucket`,
        `${name}_sum`,
        `${name}_count`,
      ]),
      ...gauges.map(([name]) => name),
    ];

    expect(new Set(written).size).toBe(written.length);
  });
});
