import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { findClosedPort, type RunningApp, startApp } from './support/app-factory.ts';
import { integrationConfig } from './support/env.ts';

describe('readiness against the compose infrastructure', () => {
  let healthy: RunningApp;
  let withoutDatabase: RunningApp;

  beforeAll(async () => {
    healthy = await startApp(integrationConfig());
    // The app must boot even when PostgreSQL is unreachable and report not-ready instead.
    const closedPort = await findClosedPort();
    withoutDatabase = await startApp(integrationConfig({ DATABASE_PORT: String(closedPort) }));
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
    const response = await fetch(`${withoutDatabase.baseUrl}/health/ready`);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      status: 'unavailable',
      checks: { postgres: 'down', sqs: 'up' },
    });
  });

  it('stays alive when a dependency is down', async () => {
    const response = await fetch(`${withoutDatabase.baseUrl}/health/live`);
    expect(response.status).toBe(200);
  });
});
