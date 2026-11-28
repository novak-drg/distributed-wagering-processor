import { describe, expect, it } from 'bun:test';
import { loadConfig } from '../config/env.schema.ts';
import {
  buildMikroOrmOptions,
  KEEPALIVE_INITIAL_DELAY_MS,
  POOL_ACQUIRE_TIMEOUT_MS,
  POOL_MAX_CONNECTIONS,
  QUERY_TIMEOUT_MS,
} from './mikro-orm.config.ts';
import { DEFAULT_TRANSACTION_RUNNER_OPTIONS } from './mikro-orm-transaction-runner.ts';
import { traceConnection } from './query-tracing.ts';
import { TimeoutClosingClient } from './timeout-closing-client.ts';

const env = {
  NODE_ENV: 'test',
  PORT: '3000',
  LOG_LEVEL: 'silent',
  SERVICE_NAME: 'wagering-processor',
  DATABASE_HOST: 'localhost',
  DATABASE_PORT: '5432',
  DATABASE_NAME: 'wagering',
  DATABASE_USER: 'wagering',
  DATABASE_PASSWORD: 'wagering',
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'test',
  SQS_ENDPOINT: 'http://localhost:4566',
  SQS_WAGER_QUEUE_NAME: 'wager-transactions.fifo',
  SQS_WAGER_DLQ_NAME: 'wager-transactions-dlq.fifo',
  SQS_EVENTS_QUEUE_NAME: 'wager-events.fifo',
  SQS_MAX_RECEIVE_COUNT: '10',
  AUTH_MODE: 'anonymous',
};
const config = loadConfig(env);

describe('buildMikroOrmOptions', () => {
  it('leaves the connections untouched with tracing off', () => {
    expect(buildMikroOrmOptions(config).onCreateConnection).toBeUndefined();
  });

  it('traces the statements of every new connection with tracing on', () => {
    const traced = loadConfig({ ...env, OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' });

    expect(buildMikroOrmOptions(traced).onCreateConnection).toBe(traceConnection);
  });

  it('gives every pooled connection a client-side query deadline that closes it, and TCP keepalive', () => {
    expect(buildMikroOrmOptions(config).driverOptions).toEqual({
      Client: TimeoutClosingClient,
      connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    });
  });

  it('keeps the query deadline above the statement timeout, so the server reports a slow statement first', () => {
    expect(QUERY_TIMEOUT_MS).toBe(20_000);
    expect(QUERY_TIMEOUT_MS).toBeGreaterThan(DEFAULT_TRANSACTION_RUNNER_OPTIONS.statementTimeoutMs);
  });

  it('sizes the pool from the configuration, 20 connections by default', () => {
    const small = loadConfig({ ...env, DATABASE_POOL_MAX: '7' });

    expect(POOL_MAX_CONNECTIONS).toBe(20);
    expect(buildMikroOrmOptions(config).pool).toEqual({ max: POOL_MAX_CONNECTIONS });
    expect(buildMikroOrmOptions(small).pool).toEqual({ max: 7 });
  });

  it('takes another query deadline for tests', () => {
    expect(buildMikroOrmOptions(config, { queryTimeoutMs: 750 }).driverOptions).toMatchObject({
      query_timeout: 750,
    });
  });
});
