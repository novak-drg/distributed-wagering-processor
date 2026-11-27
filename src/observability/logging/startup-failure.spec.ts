import { describe, expect, it } from 'bun:test';
import { ConfigError, loadConfig } from '../../config/env.schema.ts';
import { TransientFailureError } from '../../shared/errors.ts';
import { logStartupFailure, startupFailureFields } from './startup-failure.ts';

const SECRET = 'marker-db.internal:5432-password-s3cr3t';

/** The error loadConfig throws for `env`. */
function configErrorOf(env: Record<string, string>): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected an invalid configuration');
}

/** The lines logStartupFailure writes for `error`, raw. */
function written(error: unknown): string[] {
  const raw: string[] = [];
  logStartupFailure(error, { write: (chunk: string) => void raw.push(chunk) });
  return raw;
}

describe('startupFailureFields', () => {
  it('gives the problems of an invalid configuration, never a value', () => {
    const error = configErrorOf({ DATABASE_PASSWORD: SECRET, PORT: SECRET });

    const fields = startupFailureFields(error);

    expect(fields.errorName).toBe('ConfigError');
    expect(fields.problems).toEqual(error.problems);
    expect(fields.problems).toContain('PORT: must be an integer');
    expect(fields.problems).toContain('DATABASE_HOST: is required');
    expect(Object.keys(fields).sort()).toEqual(['errorName', 'problems']);
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it('gives the name and code of a listen failure, without its message', () => {
    const error = Object.assign(new Error(`Failed to start server. Is port ${SECRET} in use?`), {
      code: 'EADDRINUSE',
      syscall: 'listen',
    });

    expect(startupFailureFields(error)).toEqual({ errorName: 'Error', code: 'EADDRINUSE' });
  });

  it.each([
    ['a code that is not a short token', Object.assign(new Error(SECRET), { code: `x ${SECRET}` })],
    ['a numeric code', Object.assign(new Error(SECRET), { code: 42 })],
    ['no code', new Error(SECRET)],
  ])('leaves out %s', (_label, error) => {
    expect(startupFailureFields(error)).toEqual({ errorName: 'Error' });
  });

  it('never gives the stack, even when the error has frames', () => {
    const error = new Error(SECRET);
    expect(error.stack).toContain('    at ');
    expect(startupFailureFields(error)).not.toContainKey('stack');
  });

  it('keeps the safe fields our own errors carry', () => {
    expect(startupFailureFields(new TransientFailureError('CONNECTION', 'ECONNREFUSED'))).toEqual({
      errorName: 'TransientFailureError',
      code: 'ECONNREFUSED',
      reason: 'CONNECTION',
    });
  });

  it('names something thrown that is not an Error by its type', () => {
    expect(startupFailureFields(SECRET)).toEqual({ errorName: 'string' });
  });
});

describe('logStartupFailure', () => {
  it('writes one fatal JSON line with the level label, an ISO time and no service', () => {
    const error = configErrorOf({});

    const raw = written(error);

    expect(raw).toHaveLength(1);
    expect(raw[0]?.endsWith('\n')).toBe(true);
    const line = JSON.parse(raw[0] ?? '') as Record<string, unknown>;
    expect(line).toEqual({
      level: 'fatal',
      time: expect.any(String),
      msg: 'application failed to start',
      errorName: 'ConfigError',
      problems: error.problems,
    });
    expect(new Date(String(line.time)).toISOString()).toBe(String(line.time));
  });

  it('writes no message, stack or cause of any other error', () => {
    const error = Object.assign(new Error(SECRET, { cause: new Error(SECRET) }), {
      code: 'EADDRINUSE',
    });

    const raw = written(error);

    expect(raw).toHaveLength(1);
    expect(JSON.parse(raw[0] ?? '')).toEqual({
      level: 'fatal',
      time: expect.any(String),
      msg: 'application failed to start',
      errorName: 'Error',
      code: 'EADDRINUSE',
    });
    expect(raw.join('')).not.toContain(SECRET);
  });
});
