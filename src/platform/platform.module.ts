import { Global, Module } from '@nestjs/common';
import { LOGGER } from '../observability/logging/logger.ts';
import { APPLICATION_LOGGER } from '../shared/application-logger.ts';
import { CLOCK } from '../shared/clock.ts';
import { ID_GENERATOR } from '../shared/id-generator.ts';
import { METRICS } from '../shared/metrics.ts';
import { InMemoryMetrics } from './in-memory-metrics.ts';
import { SystemClock } from './system-clock.ts';
import { UuidV7IdGenerator } from './uuid-v7-id-generator.ts';

/**
 * Implementations of the shared ports. InMemoryMetrics is exported under its class too, as the same
 * instance METRICS points to, so tests can read what was recorded.
 */
@Global()
@Module({
  providers: [
    { provide: CLOCK, useClass: SystemClock },
    { provide: ID_GENERATOR, useClass: UuidV7IdGenerator },
    InMemoryMetrics,
    { provide: METRICS, useExisting: InMemoryMetrics },
    // The pino logger already has the (fields, message) shape of ApplicationLogger.
    { provide: APPLICATION_LOGGER, useExisting: LOGGER },
  ],
  exports: [CLOCK, ID_GENERATOR, METRICS, InMemoryMetrics, APPLICATION_LOGGER],
})
export class PlatformModule {}
