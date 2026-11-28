import { describe, expect, it } from 'bun:test';
import { HEALTH_APPLICATION_NAME, healthPoolOptions } from './checkers.ts';

const CONNECTION = {
  host: 'db.internal',
  port: 6543,
  database: 'wagering',
  user: 'app',
  password: 'secret-password-1234',
};

describe('healthPoolOptions', () => {
  it('opens one connection to the database of the ORM, named apart from the requests', () => {
    expect(healthPoolOptions(CONNECTION, 2_000)).toMatchObject({
      host: 'db.internal',
      port: 6543,
      database: 'wagering',
      user: 'app',
      password: 'secret-password-1234',
      max: 1,
      application_name: 'wagering-health',
    });
    expect(HEALTH_APPLICATION_NAME).toBe('wagering-health');
  });

  it('bounds the connection, the statement and the answer by the check timeout', () => {
    expect(healthPoolOptions(CONNECTION, 750)).toMatchObject({
      connectionTimeoutMillis: 750,
      statement_timeout: 750,
      query_timeout: 750,
    });
  });

  it.each([0, -1, 1.5, Number.NaN])('refuses a timeout of %p', (timeoutMs) => {
    expect(() => healthPoolOptions(CONNECTION, timeoutMs)).toThrow(RangeError);
  });
});
