import { describe, expect, it } from 'bun:test';
import {
  formatValue,
  type MetricFamily,
  PROMETHEUS_CONTENT_TYPE,
  renderPrometheusText,
} from './prometheus-text.ts';

const lines = (...text: string[]): string => `${text.join('\n')}\n`;

describe('renderPrometheusText', () => {
  it('writes a counter: HELP, TYPE, then one line per sample', () => {
    const family: MetricFamily = {
      type: 'counter',
      name: 'jobs_total',
      help: 'Jobs done.',
      samples: [
        { labels: {}, value: 3 },
        { labels: { status: 'ok' }, value: 2 },
      ],
    };

    expect(renderPrometheusText([family])).toBe(
      lines(
        '# HELP jobs_total Jobs done.',
        '# TYPE jobs_total counter',
        'jobs_total 3',
        'jobs_total{status="ok"} 2',
      ),
    );
  });

  it('writes a gauge', () => {
    const family: MetricFamily = {
      type: 'gauge',
      name: 'queue_depth',
      help: 'Messages waiting.',
      samples: [{ labels: { queue: 'a' }, value: 0.5 }],
    };

    expect(renderPrometheusText([family])).toBe(
      lines(
        '# HELP queue_depth Messages waiting.',
        '# TYPE queue_depth gauge',
        'queue_depth{queue="a"} 0.5',
      ),
    );
  });

  it('writes a histogram with cumulative buckets, +Inf equal to _count, _sum and _count', () => {
    const family: MetricFamily = {
      type: 'histogram',
      name: 'wait_seconds',
      help: 'Waits.',
      bounds: [0.1, 1, 10],
      samples: [{ labels: {}, counts: [2, 0, 3, 1], sum: 12.5 }],
    };

    expect(renderPrometheusText([family])).toBe(
      lines(
        '# HELP wait_seconds Waits.',
        '# TYPE wait_seconds histogram',
        'wait_seconds_bucket{le="0.1"} 2',
        'wait_seconds_bucket{le="1"} 2',
        'wait_seconds_bucket{le="10"} 5',
        'wait_seconds_bucket{le="+Inf"} 6',
        'wait_seconds_sum 12.5',
        'wait_seconds_count 6',
      ),
    );
  });

  it('writes each labelled histogram series with its labels before le', () => {
    const family: MetricFamily = {
      type: 'histogram',
      name: 'handling_seconds',
      help: 'Handling.',
      bounds: [1],
      samples: [
        { labels: { disposition: 'ACK', a: 'x' }, counts: [1, 1], sum: 3 },
        { labels: { disposition: 'RETRY' }, counts: [0, 0], sum: 0 },
      ],
    };

    expect(renderPrometheusText([family])).toBe(
      lines(
        '# HELP handling_seconds Handling.',
        '# TYPE handling_seconds histogram',
        'handling_seconds_bucket{a="x",disposition="ACK",le="1"} 1',
        'handling_seconds_bucket{a="x",disposition="ACK",le="+Inf"} 2',
        'handling_seconds_sum{a="x",disposition="ACK"} 3',
        'handling_seconds_count{a="x",disposition="ACK"} 2',
        'handling_seconds_bucket{disposition="RETRY",le="1"} 0',
        'handling_seconds_bucket{disposition="RETRY",le="+Inf"} 0',
        'handling_seconds_sum{disposition="RETRY"} 0',
        'handling_seconds_count{disposition="RETRY"} 0',
      ),
    );
  });

  it('counts missing bucket entries as zero', () => {
    const family: MetricFamily = {
      type: 'histogram',
      name: 'short_seconds',
      help: 'Short.',
      bounds: [1, 2],
      samples: [{ labels: {}, counts: [4], sum: 1 }],
    };

    expect(renderPrometheusText([family])).toContain('short_seconds_bucket{le="+Inf"} 4\n');
    expect(renderPrometheusText([family])).toContain('short_seconds_count 4\n');
  });

  it('sorts the labels by name', () => {
    const family: MetricFamily = {
      type: 'counter',
      name: 'm_total',
      help: 'M.',
      samples: [{ labels: { zeta: '1', alpha: '2', mid: '3' }, value: 1 }],
    };

    expect(renderPrometheusText([family])).toContain('m_total{alpha="2",mid="3",zeta="1"} 1\n');
  });

  it('escapes backslash and line feed in HELP, and leaves quotes as they are', () => {
    const family: MetricFamily = {
      type: 'gauge',
      name: 'g',
      help: 'a\\b "c"\nd',
      samples: [],
    };

    expect(renderPrometheusText([family])).toBe(lines('# HELP g a\\\\b "c"\\nd', '# TYPE g gauge'));
  });

  it('escapes backslash, double quote and line feed in label values', () => {
    const family: MetricFamily = {
      type: 'gauge',
      name: 'g',
      help: 'G.',
      samples: [{ labels: { path: 'C:\\x "y"\nz' }, value: 1 }],
    };

    expect(renderPrometheusText([family])).toContain('g{path="C:\\\\x \\"y\\"\\nz"} 1\n');
  });

  it('writes a family without samples as HELP and TYPE only', () => {
    const families: MetricFamily[] = [
      { type: 'gauge', name: 'empty', help: 'Nothing yet.', samples: [] },
      { type: 'histogram', name: 'empty_seconds', help: 'Nothing.', bounds: [1], samples: [] },
      { type: 'counter', name: 'after_total', help: 'After.', samples: [{ labels: {}, value: 1 }] },
    ];

    expect(renderPrometheusText(families)).toBe(
      lines(
        '# HELP empty Nothing yet.',
        '# TYPE empty gauge',
        '# HELP empty_seconds Nothing.',
        '# TYPE empty_seconds histogram',
        '# HELP after_total After.',
        '# TYPE after_total counter',
        'after_total 1',
      ),
    );
  });

  it('writes NaN, +Inf, -Inf, large and small numbers in the format the parser reads', () => {
    const family: MetricFamily = {
      type: 'gauge',
      name: 'g',
      help: 'G.',
      samples: [
        { labels: { v: 'nan' }, value: Number.NaN },
        { labels: { v: 'inf' }, value: Number.POSITIVE_INFINITY },
        { labels: { v: 'ninf' }, value: Number.NEGATIVE_INFINITY },
        { labels: { v: 'big' }, value: 1e21 },
        { labels: { v: 'small' }, value: 1e-7 },
        { labels: { v: 'negative' }, value: -2.5 },
      ],
    };

    expect(renderPrometheusText([family])).toBe(
      lines(
        '# HELP g G.',
        '# TYPE g gauge',
        'g{v="nan"} NaN',
        'g{v="inf"} +Inf',
        'g{v="ninf"} -Inf',
        'g{v="big"} 1e+21',
        'g{v="small"} 1e-7',
        'g{v="negative"} -2.5',
      ),
    );
  });

  it('ends with a line feed and writes nothing for no family', () => {
    const text = renderPrometheusText([{ type: 'gauge', name: 'g', help: 'G.', samples: [] }]);

    expect(text.endsWith('\n')).toBe(true);
    expect(text.endsWith('\n\n')).toBe(false);
    expect(renderPrometheusText([])).toBe('');
  });
});

describe('formatValue', () => {
  it('spells out the special values and keeps the others as JavaScript writes them', () => {
    expect(formatValue(Number.NaN)).toBe('NaN');
    expect(formatValue(Number.POSITIVE_INFINITY)).toBe('+Inf');
    expect(formatValue(Number.NEGATIVE_INFINITY)).toBe('-Inf');
    expect(formatValue(0)).toBe('0');
    expect(formatValue(0.0025)).toBe('0.0025');
    expect(formatValue(300)).toBe('300');
    expect(formatValue(1e21)).toBe('1e+21');
  });
});

describe('PROMETHEUS_CONTENT_TYPE', () => {
  it('is the text format version 0.0.4 in UTF-8', () => {
    expect(PROMETHEUS_CONTENT_TYPE).toBe('text/plain; version=0.0.4; charset=utf-8');
  });
});
