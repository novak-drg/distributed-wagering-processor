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

const MARKER = 'marker-host-db.internal:5432-user-wagering';

/** A service whose log lines are kept, raw and parsed. */
function observed(postgres: DependencyChecker, sqs: DependencyChecker, timeoutMs = 50) {
  const raw: string[] = [];
  const service = new HealthService(
    postgres,
    sqs,
    timeoutMs,
    createLogger(
      { logLevel: 'info', serviceName: 'test' },
      { write: (line) => void raw.push(line) },
    ),
  );
  const lines = () => raw.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { service, raw, lines };
}

function failingWith(error: unknown): DependencyChecker {
  return {
    check: async () => {
      throw error;
    },
  };
}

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

  it('aborts the signal given to a checker when the timeout expires', async () => {
    let received: AbortSignal | undefined;
    const slow: DependencyChecker = {
      check: (signal) => {
        received = signal;
        return new Promise<void>(() => {});
      },
    };
    const service = new HealthService(up, slow, 30, logger);

    expect(received).toBeUndefined();
    const report = await service.readiness();

    expect(report.checks.sqs).toBe('down');
    expect(received?.aborted).toBe(true);
    expect(received?.reason).toMatchObject({ name: 'CheckTimeoutError' });
  });

  it('leaves the signal of a checker that answered in time unaborted', async () => {
    const signals: AbortSignal[] = [];
    const quick: DependencyChecker = {
      check: async (signal) => {
        signals.push(signal);
      },
    };
    const service = new HealthService(quick, quick, 30, logger);

    await service.readiness();

    expect(signals).toHaveLength(2);
    expect(signals.every((signal) => !signal.aborted)).toBe(true);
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

describe('HealthService.readiness during shutdown', () => {
  it('reports shutting_down after onModuleDestroy, with every dependency up', async () => {
    const service = new HealthService(up, up, 50, logger);
    service.onModuleDestroy();
    expect(await service.readiness()).toEqual({
      status: 'shutting_down',
      checks: { postgres: 'up', sqs: 'up' },
    });
  });

  it('reports shutting_down after onModuleDestroy with a dependency down, still naming it', async () => {
    const service = new HealthService(up, down, 50, logger);
    service.onModuleDestroy();
    expect(await service.readiness()).toEqual({
      status: 'shutting_down',
      checks: { postgres: 'up', sqs: 'down' },
    });
  });

  it('reports shutting_down when shutdown starts while the checks run', async () => {
    let finish: () => void = () => {};
    const pending: DependencyChecker = {
      check: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    };
    const service = new HealthService(pending, up, 500, logger);
    const report = service.readiness();
    service.onModuleDestroy();
    finish();
    expect(await report).toEqual({
      status: 'shutting_down',
      checks: { postgres: 'up', sqs: 'up' },
    });
  });
});

describe('HealthService failure log', () => {
  it('logs the error name and code, never the message, and keeps it out of the report', async () => {
    const driverError = Object.assign(new Error(`password authentication failed: ${MARKER}`), {
      code: '28P01',
      detail: MARKER,
    });
    const { service, raw, lines } = observed(failingWith(driverError), up);

    const report = await service.readiness();

    expect(lines()).toEqual([
      expect.objectContaining({
        level: 'warn',
        msg: 'readiness check failed',
        dependency: 'postgres',
        errorName: 'Error',
        code: '28P01',
      }),
    ]);
    expect(raw.join('')).not.toContain(MARKER);
    expect(JSON.stringify(report)).not.toContain(MARKER);
    expect(report).toEqual({ status: 'unavailable', checks: { postgres: 'down', sqs: 'up' } });
  });

  it('takes the code of an AWS SDK error from Code and its name as errorName', async () => {
    const sdkError = Object.assign(new Error(MARKER), {
      name: 'QueueDoesNotExist',
      Code: 'AWS.SimpleQueueService.NonExistentQueue',
    });
    const { service, raw, lines } = observed(up, failingWith(sdkError));

    await service.readiness();

    expect(lines()[0]).toMatchObject({
      dependency: 'sqs',
      errorName: 'QueueDoesNotExist',
      code: 'AWS.SimpleQueueService.NonExistentQueue',
    });
    expect(raw.join('')).not.toContain(MARKER);
  });

  it.each([
    ['a code that is not a short token', Object.assign(new Error(MARKER), { code: `x ${MARKER}` })],
    ['a numeric code', Object.assign(new Error(MARKER), { code: 42 })],
    ['no code', new Error(MARKER)],
  ])('leaves out %s', async (_label, error) => {
    const { service, raw, lines } = observed(failingWith(error), up);

    await service.readiness();

    const [line] = lines();
    expect(line).toMatchObject({ dependency: 'postgres', errorName: 'Error' });
    expect(line).not.toContainKey('code');
    expect(raw.join('')).not.toContain(MARKER);
  });

  it('names something thrown that is not an Error by its type', async () => {
    const { service, raw, lines } = observed(failingWith(MARKER), up);

    await service.readiness();

    expect(lines()[0]).toMatchObject({ dependency: 'postgres', errorName: 'string' });
    expect(raw.join('')).not.toContain(MARKER);
  });

  it('names a timeout CheckTimeoutError', async () => {
    const { service, lines } = observed(up, hanging, 20);

    await service.readiness();

    expect(lines()).toEqual([
      expect.objectContaining({ dependency: 'sqs', errorName: 'CheckTimeoutError' }),
    ]);
    expect(lines()[0]).not.toContainKey('code');
  });

  it('writes no reason or message field', async () => {
    const { service, lines } = observed(down, down);

    await service.readiness();

    for (const line of lines()) {
      expect(Object.keys(line).sort()).toEqual(
        ['dependency', 'errorName', 'hostname', 'level', 'msg', 'pid', 'service', 'time'].sort(),
      );
    }
  });
});
