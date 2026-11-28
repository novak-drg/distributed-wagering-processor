import { describe, expect, it } from 'bun:test';
import { ConfigError, DEFAULT_DATABASE_POOL_MAX, loadConfig } from './env.schema.ts';

const validEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  LOG_LEVEL: 'info',
  SERVICE_NAME: 'wagering-processor',
  DATABASE_HOST: 'localhost',
  DATABASE_PORT: '5432',
  DATABASE_NAME: 'wagering',
  DATABASE_USER: 'wagering',
  DATABASE_PASSWORD: 'super-secret-db-password',
  AWS_REGION: 'us-east-1',
  AWS_ACCESS_KEY_ID: 'test',
  AWS_SECRET_ACCESS_KEY: 'super-secret-aws-key',
  SQS_ENDPOINT: 'http://localhost:4566',
  SQS_WAGER_QUEUE_NAME: 'wager-transactions.fifo',
  SQS_WAGER_DLQ_NAME: 'wager-transactions-dlq.fifo',
  SQS_EVENTS_QUEUE_NAME: 'wager-events.fifo',
  SQS_MAX_RECEIVE_COUNT: '5',
  AUTH_MODE: 'anonymous',
};

const oidcEnv = {
  ...validEnv,
  AUTH_MODE: 'oidc',
  OIDC_ISSUER: 'http://localhost:8080/realms/wagering',
  OIDC_AUDIENCE: 'wagering-api',
  OIDC_JWKS_URL: 'http://keycloak:8080/realms/wagering/protocol/openid-connect/certs',
};

function failureOf(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected loadConfig to throw');
}

describe('loadConfig', () => {
  it('parses a valid environment into typed values', () => {
    const config = loadConfig(validEnv);
    expect(config.port).toBe(3000);
    expect(config.database).toEqual({
      host: 'localhost',
      port: 5432,
      name: 'wagering',
      user: 'wagering',
      password: 'super-secret-db-password',
    });
    expect(config.sqs.maxReceiveCount).toBe(5);
    expect(config.sqs.wagerQueueName).toBe('wager-transactions.fifo');
    expect(config.sqs.eventsQueueName).toBe('wager-events.fifo');
  });

  it('requires the events queue name', () => {
    const { SQS_EVENTS_QUEUE_NAME: _removed, ...rest } = validEnv;

    expect(failureOf(rest).problems).toEqual(['SQS_EVENTS_QUEUE_NAME: is required']);
    expect(failureOf({ ...validEnv, SQS_EVENTS_QUEUE_NAME: '' }).problems).toEqual([
      'SQS_EVENTS_QUEUE_NAME: must not be empty',
    ]);
  });

  it('refuses a queue name used for two of the three queues, naming the variables only', () => {
    const queue = validEnv.SQS_WAGER_QUEUE_NAME;
    const dlq = validEnv.SQS_WAGER_DLQ_NAME;

    expect(failureOf({ ...validEnv, SQS_WAGER_DLQ_NAME: queue }).problems).toEqual([
      'SQS_WAGER_DLQ_NAME: must differ from SQS_WAGER_QUEUE_NAME',
    ]);
    expect(failureOf({ ...validEnv, SQS_EVENTS_QUEUE_NAME: queue }).problems).toEqual([
      'SQS_EVENTS_QUEUE_NAME: must differ from SQS_WAGER_QUEUE_NAME',
    ]);
    expect(failureOf({ ...validEnv, SQS_EVENTS_QUEUE_NAME: dlq }).problems).toEqual([
      'SQS_EVENTS_QUEUE_NAME: must differ from SQS_WAGER_DLQ_NAME',
    ]);
    const all = failureOf({ ...validEnv, SQS_WAGER_DLQ_NAME: queue, SQS_EVENTS_QUEUE_NAME: queue });
    expect(all.problems).toEqual([
      'SQS_WAGER_DLQ_NAME: must differ from SQS_WAGER_QUEUE_NAME',
      'SQS_EVENTS_QUEUE_NAME: must differ from SQS_WAGER_QUEUE_NAME',
    ]);
    expect(all.message).not.toContain(queue);
  });

  it('reports repeated queue names together with the other problems', () => {
    const error = failureOf({
      ...validEnv,
      PORT: 'not-a-number',
      SQS_EVENTS_QUEUE_NAME: validEnv.SQS_WAGER_DLQ_NAME,
    });

    expect(error.problems).toEqual([
      'PORT: must be an integer',
      'SQS_EVENTS_QUEUE_NAME: must differ from SQS_WAGER_DLQ_NAME',
    ]);
  });

  it('names a missing and an invalid variable in one error', () => {
    const { DATABASE_HOST: _removed, ...rest } = validEnv;
    const error = failureOf({ ...rest, SQS_MAX_RECEIVE_COUNT: '0', PORT: 'not-a-number' });

    expect(error.problems).toHaveLength(3);
    expect(error.message).toContain('DATABASE_HOST: is required');
    expect(error.message).toContain('SQS_MAX_RECEIVE_COUNT');
    expect(error.message).toContain('PORT: must be an integer');
  });

  it('never prints a value', () => {
    const error = failureOf({
      ...validEnv,
      LOG_LEVEL: 'leaked-log-level-value',
      SQS_ENDPOINT: 'not a url with secret-token',
      PORT: 'port-secret',
    });

    expect(error.message).toContain('LOG_LEVEL');
    expect(error.message).toContain('SQS_ENDPOINT');
    expect(error.message).toContain('PORT');
    for (const leaked of [
      'leaked-log-level-value',
      'secret-token',
      'port-secret',
      validEnv.DATABASE_PASSWORD,
      validEnv.AWS_SECRET_ACCESS_KEY,
    ]) {
      expect(error.message).not.toContain(leaked);
    }
  });

  it('turns tracing off when the OTLP endpoint is absent or empty', () => {
    expect(loadConfig(validEnv).tracing).toEqual({ enabled: false });
    expect(loadConfig({ ...validEnv, OTEL_EXPORTER_OTLP_ENDPOINT: '' }).tracing).toEqual({
      enabled: false,
    });
  });

  it('turns tracing on with the OTLP endpoint, without a trailing slash', () => {
    for (const endpoint of [
      'http://otel-collector:4318',
      'http://otel-collector:4318/',
      'http://otel-collector:4318//',
    ]) {
      expect(loadConfig({ ...validEnv, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }).tracing).toEqual({
        enabled: true,
        otlpEndpoint: 'http://otel-collector:4318',
      });
    }
    expect(
      loadConfig({ ...validEnv, OTEL_EXPORTER_OTLP_ENDPOINT: 'https://collector.local/otlp/' })
        .tracing,
    ).toEqual({ enabled: true, otlpEndpoint: 'https://collector.local/otlp' });
  });

  it('refuses an OTLP endpoint that is not an http(s) URL, without printing it', () => {
    for (const endpoint of ['not a url secret-token', 'otel-collector:4318', 'ftp://collector']) {
      const error = failureOf({ ...validEnv, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint });

      expect(error.problems).toEqual([
        'OTEL_EXPORTER_OTLP_ENDPOINT: must be empty or an http(s) URL',
      ]);
      expect(error.message).not.toContain(endpoint);
    }
  });

  it('rejects empty strings and out-of-range ports', () => {
    const error = failureOf({ ...validEnv, SERVICE_NAME: '', DATABASE_PORT: '70000' });
    expect(error.message).toContain('SERVICE_NAME: must not be empty');
    expect(error.message).toContain('DATABASE_PORT: must be <= 65535');
  });

  it('gives the pool 20 connections when DATABASE_POOL_MAX is absent', () => {
    expect(DEFAULT_DATABASE_POOL_MAX).toBe(20);
    expect(loadConfig(validEnv).databasePool).toEqual({ maxConnections: 20 });
  });

  it('reads DATABASE_POOL_MAX between 1 and 100', () => {
    for (const value of ['1', '5', '100']) {
      expect(loadConfig({ ...validEnv, DATABASE_POOL_MAX: value }).databasePool).toEqual({
        maxConnections: Number(value),
      });
    }
  });

  it.each([
    ['0', 'DATABASE_POOL_MAX: must be >= 1'],
    ['101', 'DATABASE_POOL_MAX: must be <= 100'],
    ['', 'DATABASE_POOL_MAX: must be an integer'],
    ['ten', 'DATABASE_POOL_MAX: must be an integer'],
    ['2.5', 'DATABASE_POOL_MAX: must be an integer'],
  ])('refuses DATABASE_POOL_MAX %p', (value, problem) => {
    expect(failureOf({ ...validEnv, DATABASE_POOL_MAX: value }).problems).toEqual([problem]);
  });
});

describe('loadConfig authentication', () => {
  it('requires AUTH_MODE, with no default', () => {
    const { AUTH_MODE: _removed, ...rest } = validEnv;

    expect(failureOf(rest).problems).toEqual(['AUTH_MODE: must be one of: anonymous, oidc']);
    expect(failureOf({ ...validEnv, AUTH_MODE: '' }).problems).toEqual([
      'AUTH_MODE: must be one of: anonymous, oidc',
    ]);
  });

  it('refuses an unknown mode without printing it', () => {
    const error = failureOf({ ...validEnv, AUTH_MODE: 'leaked-mode-value' });

    expect(error.problems).toEqual(['AUTH_MODE: must be one of: anonymous, oidc']);
    expect(error.message).not.toContain('leaked-mode-value');
  });

  it('is anonymous without any OIDC variable, and ignores them when they are set', () => {
    expect(loadConfig(validEnv).auth).toEqual({ mode: 'anonymous' });
    expect(loadConfig({ ...oidcEnv, AUTH_MODE: 'anonymous', OIDC_ISSUER: 'junk' }).auth).toEqual({
      mode: 'anonymous',
    });
  });

  it('reads the issuer, the audience and the key set URL in oidc mode', () => {
    expect(loadConfig(oidcEnv).auth).toEqual({
      mode: 'oidc',
      issuer: 'http://localhost:8080/realms/wagering',
      audience: 'wagering-api',
      jwksUrl: 'http://keycloak:8080/realms/wagering/protocol/openid-connect/certs',
    });
  });

  it.each(['OIDC_ISSUER', 'OIDC_AUDIENCE', 'OIDC_JWKS_URL'] as const)(
    'requires %s in oidc mode, missing or empty',
    (name) => {
      const { [name]: _removed, ...rest } = oidcEnv;

      expect(failureOf(rest).problems).toEqual([`${name}: is required when AUTH_MODE is oidc`]);
      expect(failureOf({ ...oidcEnv, [name]: '' }).problems).toEqual([
        `${name}: is required when AUTH_MODE is oidc`,
      ]);
    },
  );

  it('requires the issuer and the key set location to be URLs, without printing them', () => {
    const error = failureOf({
      ...oidcEnv,
      OIDC_ISSUER: 'not a url secret-issuer',
      OIDC_JWKS_URL: 'not a url secret-jwks',
    });

    expect(error.problems).toEqual([
      'OIDC_ISSUER: must be a valid URL',
      'OIDC_JWKS_URL: must be a valid URL',
    ]);
    expect(error.message).not.toContain('secret-issuer');
    expect(error.message).not.toContain('secret-jwks');
  });

  it('accepts https as well as http for both URLs', () => {
    const https = {
      ...oidcEnv,
      OIDC_ISSUER: 'https://login.example.test/realms/wagering',
      OIDC_JWKS_URL: 'https://login.example.test/realms/wagering/protocol/openid-connect/certs',
    };

    expect(loadConfig(https).auth).toMatchObject({
      issuer: https.OIDC_ISSUER,
      jwksUrl: https.OIDC_JWKS_URL,
    });
  });

  it.each(['OIDC_ISSUER', 'OIDC_JWKS_URL'] as const)(
    'requires %s to be an http or https URL, without printing it',
    (name) => {
      for (const value of [
        'file:///etc/secret-path',
        'ftp://secret-host.test/certs',
        'javascript:secret-code',
      ]) {
        const error = failureOf({ ...oidcEnv, [name]: value });

        expect(error.problems).toEqual([`${name}: must be an http or https URL`]);
        expect(error.message).not.toContain('secret');
      }
    },
  );

  it.each(['OIDC_ISSUER', 'OIDC_JWKS_URL'] as const)(
    'refuses credentials in %s, without printing them',
    (name) => {
      for (const credentials of ['secret-user:secret-pass@', 'secret-user@', ':secret-pass@']) {
        const error = failureOf({
          ...oidcEnv,
          [name]: `http://${credentials}keycloak:8080/realms/wagering`,
        });

        expect(error.problems).toEqual([`${name}: must not hold credentials`]);
        expect(error.message).not.toContain('secret');
      }
    },
  );

  it('lists every missing OIDC variable at once', () => {
    expect(failureOf({ ...validEnv, AUTH_MODE: 'oidc' }).problems).toEqual([
      'OIDC_ISSUER: is required when AUTH_MODE is oidc',
      'OIDC_JWKS_URL: is required when AUTH_MODE is oidc',
      'OIDC_AUDIENCE: is required when AUTH_MODE is oidc',
    ]);
  });

  it('reports an OIDC problem together with another invalid variable', () => {
    const { OIDC_ISSUER: _removed, ...rest } = oidcEnv;

    expect(failureOf({ ...rest, PORT: 'not-a-number' }).problems).toEqual([
      'PORT: must be an integer',
      'OIDC_ISSUER: is required when AUTH_MODE is oidc',
    ]);
  });
});
