import type { SQSClient } from '@aws-sdk/client-sqs';
import { MikroORM } from '@mikro-orm/postgresql';
import { Module } from '@nestjs/common';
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
import { MetricsScrape } from './metrics-scrape.ts';
import { QueueDepthSource } from './queue-depth.source.ts';

/**
 * GET /metrics. Its dependencies come from global modules: PrometheusMetrics, CLOCK and
 * APPLICATION_LOGGER from PlatformModule, MikroORM from DatabaseModule, SQS_CLIENT from SqsModule.
 */
@Module({
  controllers: [MetricsController],
  providers: [
    { provide: GAUGE_READ_TIMEOUT_MS, useValue: DEFAULT_GAUGE_READ_TIMEOUT_MS },
    {
      provide: GAUGE_SOURCES,
      inject: [MikroORM, CLOCK, SQS_CLIENT, APP_CONFIG, GAUGE_READ_TIMEOUT_MS],
      useFactory: (
        orm: MikroORM,
        clock: Clock,
        client: SQSClient,
        config: AppConfig,
        timeoutMs: number,
      ): GaugeSource[] => [
        new DatabaseBacklogSource(orm, clock, timeoutMs),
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
export class MetricsModule {}
