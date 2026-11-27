// A strict reader of the Prometheus text exposition format (version 0.0.4), for tests that check
// what GET /metrics holds. promtool is the official check of the format; this reader checks
// presence and values, and refuses anything malformed instead of guessing.

export type ParsedLabels = Readonly<Record<string, string>>;

export interface ParsedSample {
  /** The family name, or `<family>_bucket`, `_sum` or `_count` for a histogram. */
  readonly name: string;
  readonly labels: ParsedLabels;
  readonly value: number;
}

export interface ParsedFamily {
  readonly name: string;
  readonly type: 'counter' | 'gauge' | 'histogram';
  readonly help: string;
  readonly samples: readonly ParsedSample[];
}

const METRIC_NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const NUMBER = /^(?:NaN|[+-]Inf|[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/;
const TYPES: ReadonlySet<string> = new Set(['counter', 'gauge', 'histogram']);
const HISTOGRAM_SUFFIXES = ['_bucket', '_sum', '_count'] as const;

class LineError extends Error {
  constructor(line: number, reason: string) {
    super(`line ${line}: ${reason}`);
    this.name = 'PrometheusTextError';
  }
}

interface Family {
  readonly name: string;
  readonly type: ParsedFamily['type'];
  readonly help: string;
  readonly samples: ParsedSample[];
  /** The line of each sample, for the checks run once the family is complete. */
  readonly lines: number[];
  readonly series: Set<string>;
}

function parseNumber(text: string, line: number, what: string): number {
  if (!NUMBER.test(text)) {
    throw new LineError(line, `${what} "${text}" is not a number`);
  }
  if (text === 'NaN') {
    return Number.NaN;
  }
  if (text === '+Inf') {
    return Number.POSITIVE_INFINITY;
  }
  if (text === '-Inf') {
    return Number.NEGATIVE_INFINITY;
  }
  return Number(text);
}

/** HELP text: only \\ and \n are escapes. */
function unescapeHelp(text: string, line: number): string {
  let result = '';
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (char !== '\\') {
      result += char;
      continue;
    }
    const next = text[at + 1];
    if (next === '\\') {
      result += '\\';
    } else if (next === 'n') {
      result += '\n';
    } else {
      throw new LineError(line, `unknown escape "\\${next ?? ''}" in HELP`);
    }
    at += 1;
  }
  return result;
}

/** `{name="value",...}` from `start` (the brace); the labels and the position after the closing brace. */
function parseLabels(
  text: string,
  start: number,
  line: number,
): { labels: Record<string, string>; end: number } {
  const labels: Record<string, string> = {};
  let at = start + 1;
  if (text[at] === '}') {
    return { labels, end: at + 1 };
  }
  while (true) {
    const equals = text.indexOf('=', at);
    if (equals === -1) {
      throw new LineError(line, 'label without a value');
    }
    const name = text.slice(at, equals);
    if (!LABEL_NAME.test(name) || name.startsWith('__')) {
      throw new LineError(line, `invalid label name "${name}"`);
    }
    if (Object.hasOwn(labels, name)) {
      throw new LineError(line, `label ${name} given twice`);
    }
    if (text[equals + 1] !== '"') {
      throw new LineError(line, `label ${name} has no quoted value`);
    }
    let value = '';
    at = equals + 2;
    while (true) {
      const char = text[at];
      if (char === undefined) {
        throw new LineError(line, `value of label ${name} is not closed`);
      }
      if (char === '"') {
        break;
      }
      if (char === '\\') {
        const next = text[at + 1];
        if (next === '\\' || next === '"') {
          value += next;
        } else if (next === 'n') {
          value += '\n';
        } else {
          throw new LineError(line, `unknown escape "\\${next ?? ''}" in label ${name}`);
        }
        at += 2;
      } else {
        value += char;
        at += 1;
      }
    }
    labels[name] = value;
    at += 1;
    if (text[at] === '}') {
      return { labels, end: at + 1 };
    }
    if (text[at] !== ',' || !LABEL_NAME.test(text[at + 1] ?? '')) {
      throw new LineError(line, `unexpected text after label ${name}`);
    }
    at += 1;
  }
}

const sortedEntries = (labels: ParsedLabels): [string, string][] =>
  Object.entries(labels).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

const seriesKey = (name: string, labels: ParsedLabels): string =>
  JSON.stringify([name, sortedEntries(labels)]);

const withoutLe = (labels: ParsedLabels): ParsedLabels =>
  Object.fromEntries(Object.entries(labels).filter(([name]) => name !== 'le'));

const sameLabels = (left: ParsedLabels, right: ParsedLabels): boolean =>
  JSON.stringify(sortedEntries(left)) === JSON.stringify(sortedEntries(right));

function owns(family: Family, sampleName: string): boolean {
  return family.type === 'histogram'
    ? HISTOGRAM_SUFFIXES.some((suffix) => sampleName === `${family.name}${suffix}`)
    : sampleName === family.name;
}

/**
 * Each series of a histogram: its buckets with `le` strictly increasing up to +Inf and cumulative
 * counts, then its _sum, then its _count, equal to the +Inf bucket.
 */
function checkHistogram(family: Family): void {
  const { name, samples, lines } = family;
  let at = 0;
  while (at < samples.length) {
    const first = samples[at] as ParsedSample;
    if (first.name !== `${name}_bucket`) {
      throw new LineError(lines[at] as number, `series of ${name} does not start with a bucket`);
    }
    const labels = withoutLe(first.labels);
    let previousBound = Number.NEGATIVE_INFINITY;
    let previousCount = Number.NEGATIVE_INFINITY;
    let infinite: number | undefined;
    while (infinite === undefined) {
      const bucket = samples[at];
      if (bucket?.name !== `${name}_bucket` || !sameLabels(withoutLe(bucket.labels), labels)) {
        throw new LineError(lines[at - 1] as number, `series of ${name} has no +Inf bucket`);
      }
      const bound = bucket.labels.le as string;
      const upper = parseNumber(bound, lines[at] as number, 'le');
      if (Number.isNaN(upper) || upper <= previousBound) {
        throw new LineError(lines[at] as number, `bucket le="${bound}" of ${name} is out of order`);
      }
      if (!(bucket.value >= previousCount)) {
        throw new LineError(lines[at] as number, `bucket counts of ${name} are not cumulative`);
      }
      previousBound = upper;
      previousCount = bucket.value;
      if (upper === Number.POSITIVE_INFINITY) {
        infinite = bucket.value;
      }
      at += 1;
    }
    for (const suffix of ['_sum', '_count'] as const) {
      const sample = samples[at];
      if (sample?.name !== `${name}${suffix}` || !sameLabels(sample.labels, labels)) {
        throw new LineError(
          lines[at] ?? (lines[at - 1] as number),
          `series of ${name} has no ${suffix} after its buckets`,
        );
      }
      if (suffix === '_count' && sample.value !== infinite) {
        throw new LineError(lines[at] as number, `+Inf bucket of ${name} differs from its _count`);
      }
      at += 1;
    }
  }
}

/**
 * The families of the text, in order. Throws on what the format forbids: a last line without a line
 * feed, HELP or TYPE given twice or out of order (each family is HELP, then TYPE, then its samples),
 * a family split in two, an invalid metric or label name, an unknown escape, a value that is not a
 * number, a series given twice, histogram buckets out of order, a +Inf bucket other than _count.
 * Also on what the application never writes: blank lines, other comments, timestamps, and types
 * other than counter, gauge and histogram.
 */
export function parsePrometheusText(text: string): ParsedFamily[] {
  if (text === '') {
    return [];
  }
  const lines = text.split('\n');
  if (lines.at(-1) !== '') {
    throw new LineError(lines.length, 'the last line does not end with a line feed');
  }
  lines.pop();
  const families: Family[] = [];
  const named = new Map<string, Family>();
  let help: { readonly name: string; readonly text: string } | undefined;
  let current: Family | undefined;

  lines.forEach((content, index) => {
    const line = index + 1;
    if (content === '') {
      throw new LineError(line, 'blank line');
    }
    if (content.startsWith('#')) {
      const helpLine = /^# HELP ([^ ]+)(?: (.*))?$/.exec(content);
      const typeLine = /^# TYPE ([^ ]+) ([^ ]+)$/.exec(content);
      if (helpLine !== null) {
        const name = helpLine[1] as string;
        if (!METRIC_NAME.test(name)) {
          throw new LineError(line, `invalid metric name "${name}"`);
        }
        if (help !== undefined) {
          throw new LineError(line, `HELP of ${help.name} is not followed by its TYPE`);
        }
        if (named.has(name)) {
          throw new LineError(line, `second HELP for ${name}`);
        }
        help = { name, text: unescapeHelp(helpLine[2] ?? '', line) };
        current = undefined;
      } else if (typeLine !== null) {
        const [, name, type] = typeLine as unknown as [string, string, string];
        if (named.has(name)) {
          throw new LineError(line, `second TYPE for ${name}`);
        }
        if (help?.name !== name) {
          throw new LineError(line, `TYPE of ${name} without its HELP right before it`);
        }
        if (!TYPES.has(type)) {
          throw new LineError(line, `type ${type} of ${name} is not counter, gauge or histogram`);
        }
        current = {
          name,
          type: type as ParsedFamily['type'],
          help: help.text,
          samples: [],
          lines: [],
          series: new Set(),
        };
        families.push(current);
        named.set(name, current);
        help = undefined;
      } else {
        throw new LineError(line, 'a comment other than HELP or TYPE');
      }
      return;
    }

    const nameEnd = content.search(/[{ ]/);
    const name = nameEnd === -1 ? content : content.slice(0, nameEnd);
    if (!METRIC_NAME.test(name)) {
      throw new LineError(line, `invalid metric name "${name}"`);
    }
    if (help !== undefined) {
      throw new LineError(line, `sample before the TYPE of ${help.name}`);
    }
    if (current === undefined || !owns(current, name)) {
      const earlier = families.find((family) => owns(family, name));
      throw new LineError(
        line,
        earlier === undefined
          ? `sample ${name} has no HELP and TYPE`
          : `family ${earlier.name} is not contiguous`,
      );
    }
    let labels: Record<string, string> = {};
    let at = name.length;
    if (content[at] === '{') {
      ({ labels, end: at } = parseLabels(content, at, line));
    }
    if (content[at] !== ' ') {
      throw new LineError(line, `no value after ${name}`);
    }
    const valueText = content.slice(at + 1);
    if (valueText.includes(' ')) {
      throw new LineError(line, `unexpected text after the value of ${name}`);
    }
    const value = parseNumber(valueText, line, 'value');
    const isBucket = current.type === 'histogram' && name === `${current.name}_bucket`;
    if (isBucket !== Object.hasOwn(labels, 'le')) {
      throw new LineError(
        line,
        isBucket ? `bucket of ${current.name} without le` : `label le outside a bucket`,
      );
    }
    const key = seriesKey(name, labels);
    if (current.series.has(key)) {
      throw new LineError(line, `series of ${name} given twice`);
    }
    current.series.add(key);
    current.samples.push({ name, labels, value });
    current.lines.push(line);
  });

  if (help !== undefined) {
    throw new LineError(lines.length, `HELP of ${help.name} is not followed by its TYPE`);
  }
  for (const family of families) {
    if (family.type === 'histogram') {
      checkHistogram(family);
    }
  }
  return families.map(({ name, type, help: familyHelp, samples }) => ({
    name,
    type,
    help: familyHelp,
    samples,
  }));
}

/**
 * The value of the sample with exactly this name and these labels (a bucket's `le` included, as
 * written, such as "0.05" or "+Inf"); undefined when there is none.
 */
export function sampleValue(
  families: readonly ParsedFamily[],
  name: string,
  labels: ParsedLabels = {},
): number | undefined {
  for (const family of families) {
    for (const sample of family.samples) {
      if (sample.name === name && sameLabels(sample.labels, labels)) {
        return sample.value;
      }
    }
  }
  return undefined;
}
