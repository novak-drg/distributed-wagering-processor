import { describe, expect, it } from 'bun:test';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_CONFIG } from '../../config/config.module.ts';
import { SQS_CLIENT } from '../../messaging/sqs/sqs.module.ts';
import { PrometheusMetrics } from '../../platform/prometheus-metrics.ts';
import { APPLICATION_LOGGER, type ApplicationLogger } from '../../shared/application-logger.ts';
import { CLOCK } from '../../shared/clock.ts';
import { GAUGE_READ_TIMEOUT_MS } from './gauges.ts';
import { MetricsModule } from './metrics.module.ts';
import { METRICS_DATABASE_POOL } from './metrics-database-pool.ts';
import { MetricsScrape } from './metrics-scrape.ts';

const silent: ApplicationLogger = { debug() {}, info() {}, warn() {}, error() {} };

/** Stands in for the global modules the application gives MetricsModule. */
@Global()
@Module({
  providers: [
    {
      provide: APP_CONFIG,
      useValue: {
        database: { host: '127.0.0.1', port: 1, name: 'none', user: 'none', password: 'none' },
        sqs: { wagerQueueName: 'a', wagerDlqName: 'b', eventsQueueName: 'c' },
      },
    },
    { provide: CLOCK, useValue: { now: () => new Date() } },
    // Every call fails at once, so the queue source settles right away.
    { provide: SQS_CLIENT, useValue: { send: async () => Promise.reject(new Error('no queues')) } },
    { provide: PrometheusMetrics, useValue: new PrometheusMetrics() },
    { provide: APPLICATION_LOGGER, useValue: silent },
  ],
  exports: [APP_CONFIG, CLOCK, SQS_CLIENT, PrometheusMetrics, APPLICATION_LOGGER],
})
class GlobalsModule {}

const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('MetricsModule', () => {
  it('gives each source 1 s per scrape unless overridden', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [GlobalsModule, MetricsModule],
    }).compile();
    try {
      expect(moduleRef.get(GAUGE_READ_TIMEOUT_MS)).toBe(1_000);
    } finally {
      await moduleRef.close();
    }
  });

  it('ends its pool on shutdown, once the read in flight settled', async () => {
    const events: string[] = [];
    const pool = {
      // A connection that never comes: only the time limit ends the read.
      connect: () => new Promise<never>(() => {}),
      end: async () => {
        events.push('pool ended');
      },
    };
    const moduleRef = await Test.createTestingModule({ imports: [GlobalsModule, MetricsModule] })
      .overrideProvider(GAUGE_READ_TIMEOUT_MS)
      .useValue(100)
      .overrideProvider(METRICS_DATABASE_POOL)
      .useValue(pool)
      .compile();
    await moduleRef.init();

    const scraped = moduleRef
      .get(MetricsScrape)
      .render()
      .then((text) => {
        events.push('scrape answered');
        return text;
      });
    const closing = moduleRef.close();
    await nextTurn();
    expect(events).toEqual([]);

    await closing;
    expect(events).toContain('pool ended');
    expect(events.filter((event) => event === 'pool ended')).toHaveLength(1);
    expect(await scraped).toContain('metrics_source_up{source="postgres"} 0\n');
  });
});
