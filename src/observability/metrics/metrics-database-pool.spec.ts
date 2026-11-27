import { describe, expect, it } from 'bun:test';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import {
  createMetricsPool,
  METRICS_APPLICATION_NAME,
  metricsPoolOptions,
} from './metrics-database-pool.ts';

const DATABASE = {
  host: 'db.internal',
  port: 6543,
  name: 'wagering',
  user: 'app',
  password: 'secret-password-1234',
};

class CapturingLogger implements ApplicationLogger {
  readonly lines: { level: string; fields: LogFields; message: string }[] = [];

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

describe('metricsPoolOptions', () => {
  it('opens one connection to the configured database, named apart from the requests', () => {
    expect(metricsPoolOptions(DATABASE, 1_000)).toMatchObject({
      host: 'db.internal',
      port: 6543,
      database: 'wagering',
      user: 'app',
      password: 'secret-password-1234',
      max: 1,
      application_name: 'wagering-metrics',
    });
    expect(METRICS_APPLICATION_NAME).toBe('wagering-metrics');
  });

  it('bounds the connection, the statement and the answer by the read time limit', () => {
    expect(metricsPoolOptions(DATABASE, 750)).toMatchObject({
      connectionTimeoutMillis: 750,
      statement_timeout: 750,
      query_timeout: 750,
    });
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a time limit of %p', (timeoutMs) => {
    expect(() => metricsPoolOptions(DATABASE, timeoutMs)).toThrow(RangeError);
  });
});

describe('createMetricsPool', () => {
  it('logs the error of an idle connection by name, without its message', async () => {
    const logger = new CapturingLogger();
    const pool = createMetricsPool(DATABASE, 1_000, logger);
    try {
      (pool as unknown as { emit(event: string, error: Error): boolean }).emit(
        'error',
        new Error(`connection to ${DATABASE.password} lost`),
      );

      expect(logger.lines).toEqual([
        {
          level: 'warn',
          fields: expect.objectContaining({ source: 'postgres', errorName: 'Error' }),
          message: 'metrics connection failed',
        },
      ]);
      expect(JSON.stringify(logger.lines)).not.toContain(DATABASE.password);
    } finally {
      await pool.end();
    }
  });
});
