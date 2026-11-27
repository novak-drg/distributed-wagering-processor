import { type AppConfig, loadConfig } from '../../../src/config/env.schema.ts';

/**
 * Local defaults matching the host ports published by docker-compose.yml. Only the two published
 * port variables are read from the process environment, so a developer's .env cannot change what
 * the suite talks to.
 */
export function integrationEnv(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    NODE_ENV: 'test',
    PORT: '3000',
    LOG_LEVEL: 'silent',
    SERVICE_NAME: 'wagering-processor-integration',
    DATABASE_HOST: '127.0.0.1',
    DATABASE_PORT: process.env.POSTGRES_HOST_PORT ?? '5432',
    DATABASE_NAME: 'wagering',
    DATABASE_USER: 'wagering',
    DATABASE_PASSWORD: 'wagering',
    AWS_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'test',
    AWS_SECRET_ACCESS_KEY: 'test',
    SQS_ENDPOINT: `http://127.0.0.1:${process.env.SQS_HOST_PORT ?? '4566'}`,
    SQS_WAGER_QUEUE_NAME: 'wager-transactions.fifo',
    SQS_WAGER_DLQ_NAME: 'wager-transactions-dlq.fifo',
    SQS_EVENTS_QUEUE_NAME: 'wager-events.fifo',
    SQS_MAX_RECEIVE_COUNT: '5',
    // The suite authenticates nobody unless a test asks for an authenticator of its own.
    AUTH_MODE: 'anonymous',
    ...overrides,
  };
}

export function integrationConfig(overrides: Record<string, string> = {}): AppConfig {
  return loadConfig(integrationEnv(overrides));
}
