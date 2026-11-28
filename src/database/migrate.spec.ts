import { describe, expect, it } from 'bun:test';
import { ConfigError, loadConfig } from '../config/env.schema.ts';
import { migrationFailureLine } from './migrate.ts';

const SECRET = 'marker-insert into wallets values (player-42, 100.00)';

describe('migrationFailureLine', () => {
  it('prints the name and code of a driver error, never its message', () => {
    const error = Object.assign(new Error(SECRET), { code: '23505', detail: SECRET });

    const line = migrationFailureLine(error);

    expect(JSON.parse(line)).toEqual({
      level: 'error',
      msg: 'migration failed',
      errorName: 'Error',
      code: '23505',
    });
    expect(line).not.toContain(SECRET);
  });

  it('prints the problems of an invalid configuration', () => {
    let error: unknown;
    try {
      loadConfig({});
    } catch (thrown) {
      error = thrown;
    }
    expect(error).toBeInstanceOf(ConfigError);

    const fields = JSON.parse(migrationFailureLine(error)) as Record<string, unknown>;

    expect(fields.errorName).toBe('ConfigError');
    expect(fields.problems).toContain('DATABASE_HOST: is required');
  });

  it('names the type of something thrown that is not an error', () => {
    expect(JSON.parse(migrationFailureLine(SECRET))).toEqual({
      level: 'error',
      msg: 'migration failed',
      errorName: 'string',
    });
  });
});
