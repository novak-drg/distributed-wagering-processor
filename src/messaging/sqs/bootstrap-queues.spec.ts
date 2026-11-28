import { describe, expect, it } from 'bun:test';
import { bootstrapFailureLine } from './bootstrap-queues.ts';

const SECRET = 'marker-http://secret-host:4566/000000000000/queue';

describe('bootstrapFailureLine', () => {
  it('prints one error line with the name and code of the error, never its message', () => {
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
});
