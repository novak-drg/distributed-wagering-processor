import { describe, expect, it } from 'bun:test';
import { ConfigError, loadConfig } from '../../config/env.schema.ts';
import { bootstrapFailureLine } from './bootstrap-queues.ts';

const SECRET = 'marker-http://secret-host:4566/000000000000/queue';

describe('bootstrapFailureLine', () => {
  it('prints the name and code of an SDK error, never its message', () => {
    const error = Object.assign(new Error(SECRET), {
      name: 'InvalidParameterValue',
      Code: 'AWS.SimpleQueueService.NonExistentQueue',
    });

    const line = bootstrapFailureLine(error);

    expect(JSON.parse(line)).toEqual({
      level: 'error',
      msg: 'queue bootstrap failed',
      errorName: 'InvalidParameterValue',
      code: 'AWS.SimpleQueueService.NonExistentQueue',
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

    const fields = JSON.parse(bootstrapFailureLine(error)) as Record<string, unknown>;

    expect(fields.errorName).toBe('ConfigError');
    expect(fields.problems).toContain('SQS_ENDPOINT: is required');
  });
});
