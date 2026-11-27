import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { findClosedPort, LogCapture, type RunningApp, startApp } from './support/app-factory.ts';
import { integrationConfig } from './support/env.ts';

describe('readiness against the compose infrastructure', () => {
  let healthy: RunningApp;
  let withoutDatabase: RunningApp;
  let closedPort: number;
  const logs = new LogCapture();

  beforeAll(async () => {
    healthy = await startApp(integrationConfig());
    // The app must boot even when PostgreSQL is unreachable and report not-ready instead.
    closedPort = await findClosedPort();
    withoutDatabase = await startApp(integrationConfig({ DATABASE_PORT: String(closedPort) }), {
      logs,
    });
  });

  afterAll(async () => {
    await healthy?.close();
    await withoutDatabase?.close();
  });

  it('answers liveness without touching dependencies', async () => {
    const response = await fetch(`${healthy.baseUrl}/health/live`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  it('is ready when PostgreSQL and SQS are reachable', async () => {
    const response = await fetch(`${healthy.baseUrl}/health/ready`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'ok',
      checks: { postgres: 'up', sqs: 'up' },
    });
  });

  it('reports 503 with postgres down when the database port is closed', async () => {
    const response = await fetch(`${withoutDatabase.baseUrl}/health/ready`, {
      headers: { 'x-correlation-id': 'ready-headers' },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'unavailable',
      checks: { postgres: 'down', sqs: 'up' },
    });
    // The report is the whole body: no error body, no Retry-After, the usual JSON headers.
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('content-length')).toBe('64');
    expect(response.headers.get('x-correlation-id')).toBe('ready-headers');
    expect(response.headers.get('retry-after')).toBeNull();
  });

  it('logs the failed check by error name and code, never by the driver message', async () => {
    const response = await fetch(`${withoutDatabase.baseUrl}/health/ready`, {
      headers: { 'x-correlation-id': 'ready-log' },
    });
    const body = await response.text();

    const [line, ...others] = logs
      .withMessage('readiness check failed')
      .filter((record) => record.correlationId === 'ready-log');
    expect(others).toEqual([]);
    expect(line).toEqual({
      level: 'warn',
      time: expect.any(String),
      service: expect.any(String),
      correlationId: 'ready-log',
      dependency: 'postgres',
      errorName: expect.any(String),
      code: 'ECONNREFUSED',
      msg: 'readiness check failed',
    });
    // The driver's message names the address it tried; neither the log nor the body repeats it.
    const address = `:${closedPort}`;
    expect(logs.raw.filter((raw) => raw.includes(address))).toEqual([]);
    expect(body).not.toContain(address);
  });

  it('stays alive when a dependency is down', async () => {
    const response = await fetch(`${withoutDatabase.baseUrl}/health/live`);
    expect(response.status).toBe(200);
  });
});
