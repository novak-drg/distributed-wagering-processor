import type { MetricLabels } from '../shared/metrics.ts';

export interface ValueSample {
  readonly labels: MetricLabels;
  readonly value: number;
}

export interface HistogramSample {
  readonly labels: MetricLabels;
  /** Observations per bucket, not cumulative; the last entry counts those above every bound. */
  readonly counts: readonly number[];
  readonly sum: number;
}

export type MetricFamily =
  | {
      readonly type: 'counter' | 'gauge';
      readonly name: string;
      readonly help: string;
      readonly samples: readonly ValueSample[];
    }
  | {
      readonly type: 'histogram';
      readonly name: string;
      readonly help: string;
      /** Upper bounds, strictly increasing, without +Inf. */
      readonly bounds: readonly number[];
      readonly samples: readonly HistogramSample[];
    };

/** Content type of the Prometheus text exposition format, version 0.0.4. */
export const PROMETHEUS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

const escapeHelp = (text: string): string => text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n');

const escapeLabelValue = (text: string): string =>
  text.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');

/** A sample value as the format writes it: NaN, +Inf and -Inf spelled out, any other number as is. */
export function formatValue(value: number): string {
  if (Number.isNaN(value)) {
    return 'NaN';
  }
  if (value === Number.POSITIVE_INFINITY) {
    return '+Inf';
  }
  if (value === Number.NEGATIVE_INFINITY) {
    return '-Inf';
  }
  return String(value);
}

/** `{a="1",b="2"}` with the labels sorted by name, `le` last when given; empty without labels. */
function labelText(labels: MetricLabels, le?: string): string {
  const pairs = Object.entries(labels)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}="${escapeLabelValue(value)}"`);
  if (le !== undefined) {
    pairs.push(`le="${le}"`);
  }
  return pairs.length === 0 ? '' : `{${pairs.join(',')}}`;
}

/** The families in the text exposition format: HELP and TYPE once each, then the samples. */
export function renderPrometheusText(families: readonly MetricFamily[]): string {
  const lines: string[] = [];
  for (const family of families) {
    lines.push(`# HELP ${family.name} ${escapeHelp(family.help)}`);
    lines.push(`# TYPE ${family.name} ${family.type}`);
    if (family.type === 'histogram') {
      for (const sample of family.samples) {
        let cumulative = 0;
        family.bounds.forEach((bound, index) => {
          cumulative += sample.counts[index] ?? 0;
          lines.push(
            `${family.name}_bucket${labelText(sample.labels, formatValue(bound))} ${cumulative}`,
          );
        });
        cumulative += sample.counts[family.bounds.length] ?? 0;
        lines.push(`${family.name}_bucket${labelText(sample.labels, '+Inf')} ${cumulative}`);
        lines.push(`${family.name}_sum${labelText(sample.labels)} ${formatValue(sample.sum)}`);
        lines.push(`${family.name}_count${labelText(sample.labels)} ${cumulative}`);
      }
    } else {
      for (const sample of family.samples) {
        lines.push(`${family.name}${labelText(sample.labels)} ${formatValue(sample.value)}`);
      }
    }
  }
  // The format requires the last line to end with a line feed.
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}
