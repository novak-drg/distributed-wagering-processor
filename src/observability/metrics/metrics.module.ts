import type { SQSClient } from '@aws-sdk/client-sqs';
import { Inject, Module, type OnApplicationShutdown } from '@nestjs/common';
import type { Pool } from 'pg';
import { APP_CONFIG } from '../../config/config.module.ts';
import type { AppConfig } from '../../config/env.schema.ts';
import { QueueUrls } from '../../messaging/sqs/queue-urls.ts';
import { SQS_CLIENT } from '../../messaging/sqs/sqs.module.ts';
import { PrometheusMetrics } from '../../platform/prometheus-metrics.ts';
import { APPLICATION_LOGGER, type ApplicationLogger } from '../../shared/application-logger.ts';
import { CLOCK, type Clock } from '../../shared/clock.ts';
import { DatabaseBacklogSource } from './database-backlog.source.ts';
import {
  DEFAULT_GAUGE_READ_TIMEOUT_MS,
  GAUGE_READ_TIMEOUT_MS,
  GAUGE_SOURCES,
  type GaugeSource,
} from './gauges.ts';
import { MetricsController } from './metrics.controller.ts';
import { createMetricsPool, METRICS_DATABASE_POOL } from './metrics-database-pool.ts';
import { MetricsScrape } from './metrics-scrape.ts';
import { QueueDepthSource } from './queue-depth.source.ts';

/**
 * GET /metrics. Its dependencies come from global modules: PrometheusMetrics, CLOCK and
 * APPLICATION_LOGGER from PlatformModule, APP_CONFIG from ConfigModule, SQS_CLIENT from SqsModule.
 * The database gauges are read on a pool of the module's own, which it closes on shutdown.
 */
@Module({
  controllers: [MetricsController],
  providers: [
    { provide: GAUGE_READ_TIMEOUT_MS, useValue: DEFAULT_GAUGE_READ_TIMEOUT_MS },
    {
      provide: METRICS_DATABASE_POOL,
      inject: [APP_CONFIG, GAUGE_READ_TIMEOUT_MS, APPLICATION_LOGGER],
      useFactory: (config: AppConfig, timeoutMs: number, logger: ApplicationLogger): Pool =>
        createMetricsPool(config.database, timeoutMs, logger),
    },
    {
      provide: GAUGE_SOURCES,
      inject: [METRICS_DATABASE_POOL, CLOCK, SQS_CLIENT, APP_CONFIG],
      useFactory: (
        pool: Pool,
        clock: Clock,
        client: SQSClient,
        config: AppConfig,
      ): GaugeSource[] => [
        new DatabaseBacklogSource(pool, clock),
        // A cache of its own: three URLs, looked up on the first scrape.
        new QueueDepthSource(client, new QueueUrls(client), [
          config.sqs.wagerQueueName,
          config.sqs.wagerDlqName,
          config.sqs.eventsQueueName,
        ]),
      ],
    },
    {
      provide: MetricsScrape,
      inject: [PrometheusMetrics, GAUGE_SOURCES, GAUGE_READ_TIMEOUT_MS, APPLICATION_LOGGER],
      useFactory: (
        metrics: PrometheusMetrics,
        sources: GaugeSource[],
        timeoutMs: number,
        logger: ApplicationLogger,
      ) => new MetricsScrape(metrics, sources, timeoutMs, logger),
    },
  ],
})
export class MetricsModule implements OnApplicationShutdown {
  constructor(
    @Inject(MetricsScrape) private readonly scrape: MetricsScrape,
    @Inject(METRICS_DATABASE_POOL) private readonly pool: Pool,
  ) {}

  /** After the HTTP server closed, so no scrape starts any more: the reads in flight settle first. */
  async onApplicationShutdown(): Promise<void> {
    await this.scrape.settled();
    await this.pool.end();
  }
}
