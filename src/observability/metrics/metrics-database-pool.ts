import { Pool } from 'pg';
import type { AppConfig } from '../../config/env.schema.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';

export const METRICS_DATABASE_POOL = Symbol('MetricsDatabasePool');

/** How the gauge reads show in pg_stat_activity, apart from the sessions of the requests. */
export const METRICS_APPLICATION_NAME = 'wagering-metrics';

/**
 * The gauges' own pool: one connection, outside the pool of the requests, so a saturated request
 * pool cannot hide the backlog. Every wait on it is bounded by the gauge read time limit: the
 * connection, the statement on the server and the answer on the client.
 */
export function metricsPoolOptions(database: AppConfig['database'], timeoutMs: number) {
  // 0 would disable every one of the three bounds.
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new RangeError('the read time limit must be an integer of at least 1 millisecond');
  }
  return {
    host: database.host,
    port: database.port,
    database: database.name,
    user: database.user,
    password: database.password,
    max: 1,
    application_name: METRICS_APPLICATION_NAME,
    connectionTimeoutMillis: timeoutMs,
    statement_timeout: timeoutMs,
    query_timeout: timeoutMs,
  };
}

export function createMetricsPool(
  database: AppConfig['database'],
  timeoutMs: number,
  logger: ApplicationLogger,
): Pool {
  const pool = new Pool(metricsPoolOptions(database, timeoutMs));
  // Without a listener the error of an idle connection would end the process.
  pool.on('error', (error) => {
    logger.warn({ source: 'postgres', ...safeErrorFields(error) }, 'metrics connection failed');
  });
  return pool;
}
