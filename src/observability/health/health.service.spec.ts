import { describe, expect, it } from 'bun:test';
import { createLogger } from '../logging/logger.ts';
import { type DependencyChecker, HealthService } from './health.service.ts';

const up: DependencyChecker = { check: async () => {} };
const down: DependencyChecker = {
  check: async () => {
    throw new Error('connection refused');
  },
};
const hanging: DependencyChecker = { check: () => new Promise<void>(() => {}) };

const logger = createLogger({ logLevel: 'silent', serviceName: 'test' });

describe('HealthService.readiness', () => {
  it('reports ok when every dependency is up', async () => {
    const service = new HealthService(up, up, 50, logger);
    expect(await service.readiness()).toEqual({
      status: 'ok',
      checks: { postgres: 'up', sqs: 'up' },
    });
  });

  it('reports unavailable and names the failing dependency', async () => {
    const service = new HealthService(down, up, 50, logger);
    expect(await service.readiness()).toEqual({
      status: 'unavailable',
      checks: { postgres: 'down', sqs: 'up' },
    });
  });

  it('reports a hanging checker as down after the timeout', async () => {
    const service = new HealthService(up, hanging, 30, logger);
    const startedAt = performance.now();
    const report = await service.readiness();
    const elapsed = performance.now() - startedAt;

    expect(report).toEqual({ status: 'unavailable', checks: { postgres: 'up', sqs: 'down' } });
    expect(elapsed).toBeGreaterThanOrEqual(25);
    expect(elapsed).toBeLessThan(1000);
  });

  it('runs both checks in parallel', async () => {
    const slow: DependencyChecker = {
      check: () => new Promise((resolve) => setTimeout(resolve, 100)),
    };
    const service = new HealthService(slow, slow, 500, logger);
    const startedAt = performance.now();
    await service.readiness();
    expect(performance.now() - startedAt).toBeLessThan(190);
  });
});
