import { describe, expect, it } from 'bun:test';
import { PrometheusMetrics } from '../../platform/prometheus-metrics.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import { GAUGES, type GaugeReading, type GaugeSource, type GaugeSourceName } from './gauges.ts';
import { MetricsScrape } from './metrics-scrape.ts';

const TIMEOUT_MS = 50;
const SECRET = 'secret-value-4242';

interface Line {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: Line[] = [];

  debug(fields: LogFields, message: string): void {
    this.lines.push({ level: 'debug', fields, message });
  }

  info(fields: LogFields, message: string): void {
    this.lines.push({ level: 'info', fields, message });
  }

  warn(fields: LogFields, message: string): void {
    this.lines.push({ level: 'warn', fields, message });
  }

  error(fields: LogFields, message: string): void {
    this.lines.push({ level: 'error', fields, message });
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** A source whose every read waits until the test settles it. */
class ControlledSource implements GaugeSource {
  readonly reads: { readonly signal: AbortSignal; readonly answer: Deferred<GaugeReading[]> }[] =
    [];

  constructor(readonly source: GaugeSourceName) {}

  read(signal: AbortSignal): Promise<readonly GaugeReading[]> {
    const answer = deferred<GaugeReading[]>();
    this.reads.push({ signal, answer });
    return answer.promise;
  }
}

const POSTGRES_READINGS: GaugeReading[] = [
  { name: 'outbox_pending_messages', value: 3 },
  { name: 'outbox_oldest_pending_age_seconds', value: 1.5 },
  { name: 'wager_transactions_pending_reference', value: 0 },
];

const answering = (source: GaugeSourceName, readings: GaugeReading[]): GaugeSource => ({
  source,
  read: async () => readings,
});

const failing = (source: GaugeSourceName): GaugeSource => ({
  source,
  read: async () => {
    throw new Error(`cannot read ${SECRET}`);
  },
});

/** Lets every pending promise job run, then one more turn of the event loop. */
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The sample lines of the text, without HELP and TYPE. */
const samples = (text: string): string[] =>
  text.split('\n').filter((line) => line !== '' && !line.startsWith('#'));

function scrapeOf(sources: readonly GaugeSource[], metrics = new PrometheusMetrics()) {
  const logger = new CapturingLogger();
  return { scrape: new MetricsScrape(metrics, sources, TIMEOUT_MS, logger), logger };
}

describe('MetricsScrape', () => {
  it('writes the counters and histograms first, then every gauge family and metrics_source_up', async () => {
    const metrics = new PrometheusMetrics();
    metrics.increment('wager_transactions_total', { status: 'PROCESSED', replay: 'false' });
    const { scrape } = scrapeOf([answering('postgres', POSTGRES_READINGS)], metrics);

    const text = await scrape.render();

    const families = text
      .split('\n')
      .filter((line) => line.startsWith('# TYPE '))
      .map((line) => line.split(' ')[2]);
    const own = metrics.families().map((family) => family.name);
    expect(families).toEqual([...own, ...Object.keys(GAUGES), 'metrics_source_up']);
    expect(text).toContain('wager_transactions_total{replay="false",status="PROCESSED"} 1\n');
    expect(text.endsWith('\n')).toBe(true);
  });

  it('writes the readings of a source that answers, and metrics_source_up 1', async () => {
    const queues: GaugeReading[] = [
      { name: 'sqs_queue_messages', labels: { queue: 'q.fifo', state: 'visible' }, value: 2 },
      { name: 'sqs_queue_messages', labels: { queue: 'q.fifo', state: 'in_flight' }, value: 1 },
    ];
    const { scrape, logger } = scrapeOf([
      answering('postgres', POSTGRES_READINGS),
      answering('sqs', queues),
    ]);

    const text = await scrape.render();

    expect(samples(text).slice(-7)).toEqual([
      'outbox_pending_messages 3',
      'outbox_oldest_pending_age_seconds 1.5',
      'wager_transactions_pending_reference 0',
      'sqs_queue_messages{queue="q.fifo",state="visible"} 2',
      'sqs_queue_messages{queue="q.fifo",state="in_flight"} 1',
      'metrics_source_up{source="postgres"} 1',
      'metrics_source_up{source="sqs"} 1',
    ]);
    expect(logger.lines).toEqual([]);
  });

  it.each([
    ['rejects', failing('postgres')],
    [
      'throws instead of rejecting',
      {
        source: 'postgres',
        read: () => {
          throw new Error(`cannot read ${SECRET}`);
        },
      } satisfies GaugeSource,
    ],
  ])(
    'leaves out the gauges of a source that %s, at 0, and logs it without the message',
    async (_case, source) => {
      const { scrape, logger } = scrapeOf([source, answering('sqs', [])]);

      const text = await scrape.render();

      expect(samples(text).slice(-2)).toEqual([
        'metrics_source_up{source="postgres"} 0',
        'metrics_source_up{source="sqs"} 1',
      ]);
      for (const name of Object.keys(GAUGES)) {
        expect(text).toContain(`# TYPE ${name} gauge\n`);
        expect(samples(text).filter((line) => line.startsWith(name))).toEqual([]);
      }
      expect(logger.lines).toHaveLength(1);
      const [line] = logger.lines;
      expect(line?.level).toBe('warn');
      expect(line?.message).toBe('metrics source read failed');
      expect(line?.fields).toMatchObject({ source: 'postgres', errorName: 'Error' });
      expect(Object.keys(line?.fields ?? {})).not.toContain('message');
      expect(JSON.stringify(line?.fields)).not.toContain(SECRET);
    },
  );

  it('gives up on a source that does not answer at the time limit, and aborts its read', async () => {
    const source = new ControlledSource('sqs');
    const { scrape, logger } = scrapeOf([answering('postgres', POSTGRES_READINGS), source]);

    const startedAt = performance.now();
    const text = await scrape.render();
    const elapsedMs = performance.now() - startedAt;

    expect(elapsedMs).toBeGreaterThanOrEqual(TIMEOUT_MS - 5);
    expect(elapsedMs).toBeLessThan(TIMEOUT_MS + 200);
    expect(samples(text).slice(-2)).toEqual([
      'metrics_source_up{source="postgres"} 1',
      'metrics_source_up{source="sqs"} 0',
    ]);
    expect(text).toContain('outbox_pending_messages 3\n');
    expect(logger.lines.map((line) => line.fields)).toEqual([
      expect.objectContaining({ source: 'sqs', errorName: 'GaugeReadTimeoutError' }),
    ]);
    const [read] = source.reads;
    if (read === undefined) {
      throw new Error('the source was never read');
    }
    // The signal aborts at the same time limit, counted from the start of the read.
    await new Promise<void>((resolve) => {
      if (read.signal.aborted) {
        resolve();
      } else {
        read.signal.addEventListener('abort', () => resolve(), { once: true });
      }
    });
    expect(read.signal.aborted).toBe(true);
    expect((read.signal.reason as Error).name).toBe('GaugeReadTimeoutError');
    read.answer.resolve([]);
  });

  it('logs the time limit for a source that rejects with the reason of its aborted signal', async () => {
    const aborting: GaugeSource = {
      source: 'postgres',
      read: (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    };
    const { scrape, logger } = scrapeOf([aborting]);

    const text = await scrape.render();

    expect(text).toContain('metrics_source_up{source="postgres"} 0\n');
    expect(logger.lines.map((line) => line.fields)).toEqual([
      expect.objectContaining({ source: 'postgres', errorName: 'GaugeReadTimeoutError' }),
    ]);
  });

  it('settles at once without a read in flight, and after the read in flight otherwise', async () => {
    const source = new ControlledSource('postgres');
    const { scrape } = scrapeOf([source]);
    await scrape.settled();

    await scrape.render();
    let settled = false;
    const waiting = scrape.settled().then(() => {
      settled = true;
    });
    await nextTurn();
    expect(settled).toBe(false);
    source.reads[0]?.answer.resolve([]);
    await waiting;

    expect(settled).toBe(true);
  });

  it('starts one read per source while one is in flight, and a new one once it settles', async () => {
    const source = new ControlledSource('postgres');
    const { scrape } = scrapeOf([source]);

    const [first, second] = await Promise.all([scrape.render(), scrape.render()]);
    const third = await scrape.render();

    expect(source.reads).toHaveLength(1);
    for (const text of [first, second, third]) {
      expect(text).toContain('metrics_source_up{source="postgres"} 0\n');
    }

    source.reads[0]?.answer.resolve(POSTGRES_READINGS);
    await nextTurn();
    const fourth = scrape.render();

    expect(source.reads).toHaveLength(2);
    expect(source.reads[1]?.signal.aborted).toBe(false);
    source.reads[1]?.answer.resolve([{ name: 'outbox_pending_messages', value: 7 }]);
    const text = await fourth;
    expect(text).toContain('outbox_pending_messages 7\n');
    expect(text).toContain('metrics_source_up{source="postgres"} 1\n');
  });

  it('lets a scrape that finds a read in flight use its answer', async () => {
    const source = new ControlledSource('postgres');
    const { scrape } = scrapeOf([source]);

    const first = scrape.render();
    const second = scrape.render();
    source.reads[0]?.answer.resolve(POSTGRES_READINGS);

    for (const text of await Promise.all([first, second])) {
      expect(text).toContain('outbox_pending_messages 3\n');
      expect(text).toContain('metrics_source_up{source="postgres"} 1\n');
    }
    expect(source.reads).toHaveLength(1);
  });

  it('writes only counters and histograms, and no metrics_source_up sample, without sources', async () => {
    const { scrape } = scrapeOf([]);

    const text = await scrape.render();

    expect(text).toContain('# TYPE metrics_source_up gauge\n');
    expect(samples(text).filter((line) => line.startsWith('metrics_source_up'))).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a time limit of %p', (timeoutMs) => {
    expect(
      () => new MetricsScrape(new PrometheusMetrics(), [], timeoutMs, new CapturingLogger()),
    ).toThrow(RangeError);
  });
});
