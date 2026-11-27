import { describe, expect, it } from 'bun:test';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createLogger, LOGGER } from '../observability/logging/logger.ts';
import { APPLICATION_LOGGER } from '../shared/application-logger.ts';
import { CLOCK, type Clock } from '../shared/clock.ts';
import { ID_GENERATOR, type IdGenerator } from '../shared/id-generator.ts';
import { METRICS, type Metrics } from '../shared/metrics.ts';
import { InMemoryMetrics, seriesKey } from './in-memory-metrics.ts';
import { PlatformModule } from './platform.module.ts';
import { PrometheusMetrics } from './prometheus-metrics.ts';
import { SystemClock } from './system-clock.ts';
import { UuidV7IdGenerator } from './uuid-v7-id-generator.ts';

const logger = createLogger({ logLevel: 'silent', serviceName: 'platform-spec' });

/** Stands in for the observability module, which provides LOGGER globally in the application. */
@Global()
@Module({
  providers: [{ provide: LOGGER, useValue: logger }],
  exports: [LOGGER],
})
class LoggerModule {}

async function compile() {
  return Test.createTestingModule({ imports: [LoggerModule, PlatformModule] }).compile();
}

describe('PlatformModule', () => {
  it('provides the system clock and the UUIDv7 generator', async () => {
    const moduleRef = await compile();

    expect(moduleRef.get<Clock>(CLOCK)).toBeInstanceOf(SystemClock);
    expect(moduleRef.get<IdGenerator>(ID_GENERATOR)).toBeInstanceOf(UuidV7IdGenerator);
  });

  it('points METRICS at the same PrometheusMetrics instance it exports by class', async () => {
    const moduleRef = await compile();
    const metrics = moduleRef.get<Metrics>(METRICS);

    expect(metrics).toBeInstanceOf(PrometheusMetrics);
    expect(metrics).toBe(moduleRef.get(PrometheusMetrics));
    metrics.increment('wallet_reconciliations_total', { consistent: 'true' });
    expect(
      moduleRef.get(PrometheusMetrics).snapshot().counters[
        seriesKey('wallet_reconciliations_total', { consistent: 'true' })
      ],
    ).toBe(1);
  });

  it('no longer provides InMemoryMetrics, which keeps every observed value', async () => {
    const moduleRef = await compile();

    expect(() => moduleRef.get(InMemoryMetrics)).toThrow();
  });

  it('serves APPLICATION_LOGGER with the LOGGER instance itself', async () => {
    const moduleRef = await compile();

    expect(moduleRef.get(APPLICATION_LOGGER)).toBe(logger);
    expect(moduleRef.get(APPLICATION_LOGGER)).toBe(moduleRef.get(LOGGER));
  });
});
