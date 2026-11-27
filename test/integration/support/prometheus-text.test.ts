import { describe, expect, it } from 'bun:test';
import { PrometheusMetrics } from '../../../src/platform/prometheus-metrics.ts';
import { renderPrometheusText } from '../../../src/platform/prometheus-text.ts';
import { parsePrometheusText, sampleValue } from './prometheus-text.ts';

const lines = (...content: string[]): string => `${content.join('\n')}\n`;

const GAUGE = ['# HELP g A gauge.', '# TYPE g gauge'];
const COUNTER = ['# HELP c_total A counter.', '# TYPE c_total counter'];
const HISTOGRAM = ['# HELP h_seconds A histogram.', '# TYPE h_seconds histogram'];

/** A well-formed histogram series with buckets 0.1, 1 and +Inf. */
const series = (labels = '', counts = ['1', '2', '3'], count = '3'): string[] => {
  const join = labels === '' ? '' : `${labels},`;
  return [
    `h_seconds_bucket{${join}le="0.1"} ${counts[0]}`,
    `h_seconds_bucket{${join}le="1"} ${counts[1]}`,
    `h_seconds_bucket{${join}le="+Inf"} ${counts[2]}`,
    `h_seconds_sum${labels === '' ? '' : `{${labels}}`} 1.5`,
    `h_seconds_count${labels === '' ? '' : `{${labels}}`} ${count}`,
  ];
};

describe('parsePrometheusText refuses what the format does not allow', () => {
  it.each([
    ['a last line without a line feed', `${GAUGE.join('\n')}\ng 1`, 'line feed'],
    ['HELP given twice', lines(...GAUGE, 'g 1', ...COUNTER, '# HELP g Again.'), 'second HELP'],
    ['TYPE given twice', lines(...GAUGE, '# TYPE g gauge'), 'second TYPE'],
    ['TYPE before HELP', lines('# TYPE g gauge', '# HELP g A gauge.'), 'without its HELP'],
    ['HELP without its TYPE', lines('# HELP g A gauge.', 'g 1'), 'before the TYPE'],
    ['HELP left without TYPE at the end', lines(...GAUGE, '# HELP x X.'), 'not followed'],
    ['HELP followed by another HELP', lines('# HELP g A.', ...COUNTER), 'not followed'],
    ['a sample without HELP and TYPE', lines('g 1'), 'has no HELP and TYPE'],
    [
      'a family split in two',
      lines(...GAUGE, 'g{a="1"} 1', ...COUNTER, 'g{a="2"} 2'),
      'contiguous',
    ],
    ['a sample of another family', lines(...GAUGE, 'other 1'), 'has no HELP and TYPE'],
    ['an invalid metric name in HELP', lines('# HELP 1g A.', '# TYPE 1g gauge'), 'metric name'],
    ['an invalid metric name in a sample', lines(...GAUGE, 'g-x 1'), 'metric name'],
    ['an invalid label name', lines(...GAUGE, 'g{a-b="1"} 1'), 'label name'],
    ['a label name starting with a digit', lines(...GAUGE, 'g{1a="1"} 1'), 'label name'],
    ['a reserved label name', lines(...GAUGE, 'g{__name__="x"} 1'), 'label name'],
    ['a label given twice', lines(...GAUGE, 'g{a="1",a="2"} 1'), 'twice'],
    ['an unquoted label value', lines(...GAUGE, 'g{a=1} 1'), 'quoted'],
    ['a label value not closed', lines(...GAUGE, 'g{a="1} 1'), 'not closed'],
    ['a trailing comma in the labels', lines(...GAUGE, 'g{a="1",} 1'), 'after label'],
    ['an unknown escape in a label value', lines(...GAUGE, 'g{a="x\\ty"} 1'), 'unknown escape'],
    ['an unknown escape in HELP', lines('# HELP g A \\"gauge\\".', '# TYPE g gauge'), 'escape'],
    ['a value that is not a number', lines(...GAUGE, 'g one'), 'not a number'],
    ['a value with a comma', lines(...GAUGE, 'g 1,5'), 'not a number'],
    ['infinity spelled otherwise', lines(...GAUGE, 'g Inf'), 'not a number'],
    ['no value', lines(...GAUGE, 'g'), 'no value'],
    ['an empty value', lines(...GAUGE, 'g '), 'not a number'],
    ['a series given twice', lines(...GAUGE, 'g{a="1"} 1', 'g{a="1"} 2'), 'twice'],
    [
      'a series given twice with labels reordered',
      lines(...GAUGE, 'g{a="1",b="2"} 1', 'g{b="2",a="1"} 2'),
      'twice',
    ],
    ['a series without labels given twice', lines(...COUNTER, 'c_total 1', 'c_total 2'), 'twice'],
    ['a timestamp', lines(...GAUGE, 'g 1 1700000000000'), 'after the value'],
    ['a blank line', lines(...GAUGE, '', 'g 1'), 'blank line'],
    ['another comment', lines('# a note', ...GAUGE), 'comment'],
    ['an unsupported type', lines('# HELP s A.', '# TYPE s summary'), 'not counter'],
    [
      'buckets out of order',
      lines(
        ...HISTOGRAM,
        ...series().slice(0, 1),
        'h_seconds_bucket{le="0.05"} 1',
        ...series().slice(1),
      ),
      'out of order',
    ],
    [
      'buckets that are not cumulative',
      lines(...HISTOGRAM, ...series('', ['2', '1', '3'])),
      'cumulative',
    ],
    ['a bucket without le', lines(...HISTOGRAM, 'h_seconds_bucket 1'), 'without le'],
    ['le outside a bucket', lines(...GAUGE, 'g{le="1"} 1'), 'outside a bucket'],
    [
      'a bucket le that is not a number',
      lines(...HISTOGRAM, 'h_seconds_bucket{le="x"} 1'),
      'not a number',
    ],
    ['no +Inf bucket', lines(...HISTOGRAM, ...series().filter((l) => !l.includes('+Inf'))), '+Inf'],
    [
      'a +Inf bucket other than _count',
      lines(...HISTOGRAM, ...series('', ['1', '2', '3'], '4')),
      'differs',
    ],
    ['no _sum', lines(...HISTOGRAM, ...series().filter((l) => !l.includes('_sum'))), '_sum'],
    ['no _count', lines(...HISTOGRAM, ...series().slice(0, 4)), '_count'],
    ['a series that starts with its _sum', lines(...HISTOGRAM, 'h_seconds_sum 1'), 'start'],
    [
      'two series interleaved',
      lines(
        ...HISTOGRAM,
        'h_seconds_bucket{a="1",le="0.1"} 1',
        'h_seconds_bucket{a="2",le="0.1"} 1',
        ...series('a="1"').slice(1),
      ),
      '+Inf',
    ],
  ])('throws on %s', (_case, text, reason) => {
    expect(() => parsePrometheusText(text)).toThrow(reason);
  });

  it('names the line it refuses', () => {
    expect(() => parsePrometheusText(lines(...GAUGE, 'g 1', 'g x'))).toThrow(/^line 4: /);
  });
});

describe('parsePrometheusText reads', () => {
  it('every family in order, with its type, HELP and samples', () => {
    const families = parsePrometheusText(lines(...COUNTER, 'c_total{a="x"} 3', ...GAUGE, 'g 1.5'));

    expect(families).toEqual([
      {
        name: 'c_total',
        type: 'counter',
        help: 'A counter.',
        samples: [{ name: 'c_total', labels: { a: 'x' }, value: 3 }],
      },
      {
        name: 'g',
        type: 'gauge',
        help: 'A gauge.',
        samples: [{ name: 'g', labels: {}, value: 1.5 }],
      },
    ]);
  });

  it('the escapes of label values and of HELP', () => {
    const [family] = parsePrometheusText(
      lines('# HELP g Back \\\\ slash,\\nnew line.', '# TYPE g gauge', 'g{a="q\\"b\\\\n\\n"} 1'),
    );

    expect(family?.help).toBe('Back \\ slash,\nnew line.');
    expect(family?.samples[0]?.labels).toEqual({ a: 'q"b\\n\n' });
  });

  it('NaN, +Inf, -Inf and exponents', () => {
    const families = parsePrometheusText(
      lines(
        ...GAUGE,
        'g{v="1"} NaN',
        'g{v="2"} +Inf',
        'g{v="3"} -Inf',
        'g{v="4"} 1e+21',
        'g{v="5"} 1e-7',
        'g{v="6"} -0.5',
      ),
    );

    expect(sampleValue(families, 'g', { v: '1' })).toBeNaN();
    expect(sampleValue(families, 'g', { v: '2' })).toBe(Number.POSITIVE_INFINITY);
    expect(sampleValue(families, 'g', { v: '3' })).toBe(Number.NEGATIVE_INFINITY);
    expect(sampleValue(families, 'g', { v: '4' })).toBe(1e21);
    expect(sampleValue(families, 'g', { v: '5' })).toBe(1e-7);
    expect(sampleValue(families, 'g', { v: '6' })).toBe(-0.5);
  });

  it('a family without samples', () => {
    expect(parsePrometheusText(lines(...GAUGE, ...COUNTER))).toEqual([
      { name: 'g', type: 'gauge', help: 'A gauge.', samples: [] },
      { name: 'c_total', type: 'counter', help: 'A counter.', samples: [] },
    ]);
  });

  it('histograms with and without labels, and an empty HELP', () => {
    const families = parsePrometheusText(
      lines(
        '# HELP h_seconds',
        '# TYPE h_seconds histogram',
        ...series('d="ACK"'),
        ...series('d="RETRY"', ['0', '0', '1'], '1'),
      ),
    );

    expect(families[0]?.help).toBe('');
    expect(sampleValue(families, 'h_seconds_bucket', { d: 'ACK', le: '1' })).toBe(2);
    expect(sampleValue(families, 'h_seconds_bucket', { d: 'RETRY', le: '+Inf' })).toBe(1);
    expect(sampleValue(families, 'h_seconds_count', { d: 'RETRY' })).toBe(1);
    expect(sampleValue(families, 'h_seconds_sum', { d: 'ACK' })).toBe(1.5);
  });

  it('nothing from an empty text', () => {
    expect(parsePrometheusText('')).toEqual([]);
  });

  it('what the application renders', () => {
    const metrics = new PrometheusMetrics();
    metrics.increment('wager_transactions_total', { status: 'PROCESSED', replay: 'false' });
    metrics.increment('queue_message_retries_total', { reason: 'a "quoted"\\ reason\n' });
    metrics.observe('wallet_lock_wait_seconds', 0.05);
    metrics.observe('wallet_lock_wait_seconds', 12);
    metrics.observe('queue_message_handling_seconds', 0.2, { disposition: 'ACK' });

    const families = parsePrometheusText(renderPrometheusText(metrics.families()));

    expect(families.map((family) => family.name)).toEqual(
      metrics.families().map((family) => family.name),
    );
    expect(
      sampleValue(families, 'wager_transactions_total', { status: 'PROCESSED', replay: 'false' }),
    ).toBe(1);
    expect(
      sampleValue(families, 'queue_message_retries_total', { reason: 'a "quoted"\\ reason\n' }),
    ).toBe(1);
    expect(sampleValue(families, 'wallet_lock_wait_seconds_bucket', { le: '0.05' })).toBe(1);
    expect(sampleValue(families, 'wallet_lock_wait_seconds_bucket', { le: '10' })).toBe(1);
    expect(sampleValue(families, 'wallet_lock_wait_seconds_bucket', { le: '+Inf' })).toBe(2);
    expect(sampleValue(families, 'wallet_lock_wait_seconds_count')).toBe(2);
    expect(sampleValue(families, 'duplicate_deliveries_total')).toBe(0);
  });
});

describe('sampleValue', () => {
  const families = parsePrometheusText(lines(...GAUGE, 'g 1', 'g{a="1"} 2', 'g{a="1",b="2"} 3'));

  it('matches the labels exactly, in any order', () => {
    expect(sampleValue(families, 'g')).toBe(1);
    expect(sampleValue(families, 'g', { a: '1' })).toBe(2);
    expect(sampleValue(families, 'g', { b: '2', a: '1' })).toBe(3);
  });

  it('is undefined for a sample that is not there', () => {
    expect(sampleValue(families, 'g', { a: '2' })).toBeUndefined();
    expect(sampleValue(families, 'g', { b: '2' })).toBeUndefined();
    expect(sampleValue(families, 'missing')).toBeUndefined();
  });
});
