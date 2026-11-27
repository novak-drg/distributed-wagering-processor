import type { PrometheusMetrics } from '../../platform/prometheus-metrics.ts';
import { type MetricFamily, renderPrometheusText } from '../../platform/prometheus-text.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';
import {
  GAUGES,
  type GaugeName,
  type GaugeReading,
  type GaugeSource,
  type GaugeSourceName,
  METRICS_SOURCE_UP_HELP,
} from './gauges.ts';

interface SourceResult {
  readonly source: GaugeSourceName;
  readonly up: boolean;
  readonly readings: readonly GaugeReading[];
}

class GaugeReadTimeoutError extends Error {
  override readonly name = 'GaugeReadTimeoutError';
}

/**
 * The /metrics text: this instance's counters and histograms plus the gauges read from the database
 * and the queues now. A source that fails or answers later than timeoutMs is left out
 * (metrics_source_up 0); the scrape never fails nor waits longer because of it. At most one read per
 * source is in flight: a scrape that finds one running waits on that one instead of starting another.
 */
export class MetricsScrape {
  private readonly pending = new Map<GaugeSourceName, Promise<readonly GaugeReading[]>>();

  constructor(
    private readonly metrics: PrometheusMetrics,
    private readonly sources: readonly GaugeSource[],
    private readonly timeoutMs: number,
    private readonly logger: ApplicationLogger,
  ) {
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError('the gauge read timeout must be an integer of at least 1 millisecond');
    }
  }

  async render(): Promise<string> {
    const results = await Promise.all(this.sources.map((source) => this.read(source)));
    return renderPrometheusText([...this.metrics.families(), ...gaugeFamilies(results)]);
  }

  private async read(source: GaugeSource): Promise<SourceResult> {
    const reading = this.pending.get(source.source) ?? this.start(source);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new GaugeReadTimeoutError(`no answer within ${this.timeoutMs}ms`)),
        this.timeoutMs,
      );
    });
    try {
      return { source: source.source, up: true, readings: await Promise.race([reading, deadline]) };
    } catch (error) {
      this.logger.warn(
        { source: source.source, ...safeErrorFields(error) },
        'metrics source read failed',
      );
      return { source: source.source, up: false, readings: [] };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves once no read is in flight; each one settles soon after its time limit. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()]);
    }
  }

  /** Starts a read and keeps it as the one in flight until it settles. */
  private start(source: GaugeSource): Promise<readonly GaugeReading[]> {
    const controller = new AbortController();
    // The reason a source rejects with, so the log names the time limit whichever fires first.
    const timer = setTimeout(
      () => controller.abort(new GaugeReadTimeoutError(`no answer within ${this.timeoutMs}ms`)),
      this.timeoutMs,
    );
    // Called inside an async function, so a source that throws instead of rejecting is a rejection.
    const reading = (async () => source.read(controller.signal))().finally(() => {
      clearTimeout(timer);
      if (this.pending.get(source.source) === reading) {
        this.pending.delete(source.source);
      }
    });
    this.pending.set(source.source, reading);
    return reading;
  }
}

function gaugeFamilies(results: readonly SourceResult[]): MetricFamily[] {
  const readings = results.flatMap((result) => result.readings);
  const gauges = (Object.keys(GAUGES) as GaugeName[]).map(
    (name): MetricFamily => ({
      type: 'gauge',
      name,
      help: GAUGES[name].help,
      samples: readings
        .filter((reading) => reading.name === name)
        .map((reading) => ({ labels: reading.labels ?? {}, value: reading.value })),
    }),
  );
  const up: MetricFamily = {
    type: 'gauge',
    name: 'metrics_source_up',
    help: METRICS_SOURCE_UP_HELP,
    samples: results.map((result) => ({
      labels: { source: result.source },
      value: result.up ? 1 : 0,
    })),
  };
  return [...gauges, up];
}
