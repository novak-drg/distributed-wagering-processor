import { describe, expect, it } from 'bun:test';
import { bootstrapFailureLine, redriveMaxReceiveCount } from './bootstrap-queues.ts';

describe('redriveMaxReceiveCount', () => {
  it('lets the broker redrive only after twice the receives of the consumer limit', () => {
    expect([1, 3, 10, 500].map(redriveMaxReceiveCount)).toEqual([2, 6, 20, 1000]);
  });

  it('stays within what SQS accepts, and never below the consumer limit', () => {
    expect(redriveMaxReceiveCount(501)).toBe(1000);
    expect(redriveMaxReceiveCount(1000)).toBe(1000);
    for (const limit of [1, 2, 499, 500, 501, 999, 1000]) {
      expect(redriveMaxReceiveCount(limit)).toBeGreaterThanOrEqual(limit);
    }
  });
});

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
