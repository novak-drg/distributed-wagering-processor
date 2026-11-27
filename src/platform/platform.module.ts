import { Global, Module } from '@nestjs/common';
import { LOGGER } from '../observability/logging/logger.ts';
import { APPLICATION_LOGGER } from '../shared/application-logger.ts';
import { CLOCK } from '../shared/clock.ts';
import { ID_GENERATOR } from '../shared/id-generator.ts';
import { METRICS } from '../shared/metrics.ts';
import { PrometheusMetrics } from './prometheus-metrics.ts';
import { SystemClock } from './system-clock.ts';
import { UuidV7IdGenerator } from './uuid-v7-id-generator.ts';

/**
 * Implementations of the shared ports. PrometheusMetrics is exported under its class too, as the
 * same instance METRICS points to, so the metrics endpoint can render it and tests can read it.
 */
@Global()
@Module({
  providers: [
    { provide: CLOCK, useClass: SystemClock },
    { provide: ID_GENERATOR, useClass: UuidV7IdGenerator },
    PrometheusMetrics,
    { provide: METRICS, useExisting: PrometheusMetrics },
    // The pino logger already has the (fields, message) shape of ApplicationLogger.
    { provide: APPLICATION_LOGGER, useExisting: LOGGER },
  ],
  exports: [CLOCK, ID_GENERATOR, METRICS, PrometheusMetrics, APPLICATION_LOGGER],
})
export class PlatformModule {}
