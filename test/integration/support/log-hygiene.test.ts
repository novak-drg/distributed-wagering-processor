import { describe, expect, it } from 'bun:test';
import { findLeaks, type Leak } from './log-hygiene.ts';

// findLeaks over lines and registered values passed as arguments: the global registry of the run
// is never touched, so nothing here reaches the sweep.

function leaksOf(
  lines: readonly (object | string)[],
  texts: readonly string[] = [],
  amounts: readonly string[] = [],
): Leak[] {
  return findLeaks(
    lines.map((line) => ({
      source: 'test',
      line: typeof line === 'string' ? line : JSON.stringify(line),
    })),
    { texts: new Set(texts), amounts: new Set(amounts) },
  );
}

const reasonsOf = (leaks: readonly Leak[]): string[] => leaks.map((leak) => leak.reason);

describe('findLeaks', () => {
  it('finds a registered text in a nested field', () => {
    const leaks = leaksOf(
      [{ msg: 'x', request: { owner: { ref: 'player-abc' } } }],
      ['player-abc'],
    );

    expect(reasonsOf(leaks)).toEqual(['registered text']);
    expect(leaks[0]?.source).toBe('test');
  });

  it('finds a registered text inside a longer text', () => {
    expect(
      reasonsOf(leaksOf([{ msg: 'wallet of player-abc was opened' }], ['player-abc'])),
    ).toEqual(['registered text']);
  });

  it('finds a registered amount as a token inside a text', () => {
    expect(reasonsOf(leaksOf([{ msg: 'debited 8.23 BRL' }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
    expect(reasonsOf(leaksOf([{ msg: '8.23' }], [], ['8.23']))).toEqual(['registered amount']);
    expect(reasonsOf(leaksOf([{ note: ['a', 'balance -8.23'] }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
  });

  it('finds a forbidden field at any depth, in objects and in arrays', () => {
    expect(reasonsOf(leaksOf([{ msg: 'x', balance: 1 }]))).toEqual(['forbidden field balance']);
    expect(reasonsOf(leaksOf([{ msg: 'x', request: { inner: { playerId: 'p' } } }]))).toEqual([
      'forbidden field playerId',
    ]);
    expect(reasonsOf(leaksOf([{ msg: 'x', items: [{ ok: true }, { money: {} }] }]))).toEqual([
      'forbidden field money',
    ]);
  });

  it('finds the fields that carry the text of an error, a message or a request', () => {
    for (const field of [
      'message',
      'detail',
      'cause',
      'body',
      'player_id',
      'idempotency_key',
      'payload_hash',
    ]) {
      expect(reasonsOf(leaksOf([{ msg: 'x', [field]: 'y' }]))).toEqual([
        `forbidden field ${field}`,
      ]);
      expect(reasonsOf(leaksOf([{ msg: 'x', err: { inner: [{ [field]: 'y' }] } }]))).toEqual([
        `forbidden field ${field}`,
      ]);
    }
    expect(reasonsOf(leaksOf([{ msg: 'x', err: { stack: 'at run' } }]))).toEqual([
      'forbidden field stack',
    ]);
  });

  it('accepts the detail of the line of the queue consumer, and searches it for registered values', () => {
    const line = {
      level: 'warn',
      msg: 'queue message handled',
      detail: 'f0: is not an allowed field',
    };

    expect(leaksOf([line], ['player-abc'], ['8.23'])).toEqual([]);
    expect(
      reasonsOf(
        leaksOf([{ ...line, detail: 'player-abc owes 8.23' }], ['player-abc'], ['8.23']),
      ).sort(),
    ).toEqual(['registered amount', 'registered text']);
    // Anywhere else, or on another line, it is the detail of an error.
    expect(reasonsOf(leaksOf([{ msg: 'x', detail: 'y' }]))).toEqual(['forbidden field detail']);
    expect(reasonsOf(leaksOf([{ ...line, err: { detail: 'y' } }]))).toEqual([
      'forbidden field detail',
    ]);
  });

  it('accepts the msg of the line and the frames of the top-level stack', () => {
    expect(
      leaksOf([{ level: 'error', msg: 'failed', errorName: 'X', stack: '    at run' }]),
    ).toEqual([]);
  });

  it('finds an amount followed by a full stop', () => {
    expect(reasonsOf(leaksOf([{ msg: 'balance is 8.23.' }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
    expect(reasonsOf(leaksOf([{ msg: 'debited 8.23. next' }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
    expect(reasonsOf(leaksOf(['balance is 8.23.'], [], ['8.23']))).toEqual(['registered amount']);
  });

  it('finds the same amount written with zeros added', () => {
    for (const text of ['8.2300', '8.230', 'balance 8.2300.', '8.2300 BRL', '=8.230,']) {
      expect(reasonsOf(leaksOf([{ msg: text }], [], ['8.23']))).toEqual(['registered amount']);
    }
  });

  it('does not accuse an amount inside a bigger number', () => {
    for (const text of [
      'driver pg@18.237 loaded',
      'took 1008.23 ms',
      'took 18.23',
      'took 18.23.',
      'value 8.231',
      'value 8.2305',
      'version 8.23.5',
      'at .8.23',
    ]) {
      expect(leaksOf([{ msg: text }], [], ['8.23'])).toEqual([]);
    }
    // Zeros only extend an amount written with decimals.
    expect(leaksOf([{ msg: 'took 80 ms' }], [], ['8'])).toEqual([]);
  });

  it('finds a registered text or amount used as a key', () => {
    expect(reasonsOf(leaksOf([{ msg: 'x', 'player-abc': 1 }], ['player-abc']))).toEqual([
      'registered text',
    ]);
    expect(
      reasonsOf(leaksOf([{ msg: 'x', counts: { 'player "abc"': 1 } }], ['player "abc"'])),
    ).toEqual(['registered text']);
    expect(reasonsOf(leaksOf([{ msg: 'x', '8.23': 1 }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
  });

  it('does not search the timestamp or the stack of the line for amounts', () => {
    const line = {
      level: 'error',
      time: '2026-01-01T00:08.23Z',
      stack: 'Error\n    at run (/node_modules/pg@8.23.1/lib/client.js:1:1)',
      msg: 'failed',
    };

    expect(leaksOf([line], [], ['8.23'])).toEqual([]);
  });

  it('finds a JSON number equal to an amount, at any depth', () => {
    expect(reasonsOf(leaksOf([{ msg: 'x', total: 8.23 }], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
    expect(
      reasonsOf(leaksOf([{ msg: 'x', rows: [{ sum: { value: 8.2 } }] }], [], ['8.20'])),
    ).toEqual(['registered amount']);
    expect(reasonsOf(leaksOf([{ msg: 'x', total: -4321.98 }], [], ['-4321.98']))).toEqual([
      'registered amount',
    ]);
  });

  it('does not take a different number, or a whole one, for an amount', () => {
    expect(leaksOf([{ msg: 'x', total: 8.231, count: 9, status: 82.3 }], [], ['8.23'])).toEqual([]);
    // A duration of 1 ms or a status of 200 is no 1.00 or 200.00: whole numbers are not told.
    const whole = { msg: 'x', durationMs: 1, statusCode: 200 };
    expect(leaksOf([whole], [], ['1.00', '200.00'])).toEqual([]);
  });

  it('does not take a duration for an amount', () => {
    const line = { msg: 'request completed', durationMs: 0.34, nested: { waitSeconds: 0.34 } };

    expect(leaksOf([line], [], ['0.34'])).toEqual([]);
    expect(reasonsOf(leaksOf([{ ...line, total: 0.34 }], [], ['0.34']))).toEqual([
      'registered amount',
    ]);
  });

  it('finds a registered text inside the stack: texts are looked for in the whole line', () => {
    const line = { level: 'error', stack: 'Error at player-abc', msg: 'failed' };

    expect(reasonsOf(leaksOf([line], ['player-abc']))).toEqual(['registered text']);
  });

  it('finds an amount in the stack of a nested error', () => {
    const line = { msg: 'failed', err: { stack: 'Error: debited 8.23 BRL' } };

    expect(reasonsOf(leaksOf([line], [], ['8.23'])).sort()).toEqual([
      'forbidden field stack',
      'registered amount',
    ]);
  });

  it('checks a line that is not JSON without throwing', () => {
    expect(leaksOf(['plain text, nothing sensitive'], ['player-abc'], ['8.23'])).toEqual([]);
    expect(reasonsOf(leaksOf(['plain text of player-abc'], ['player-abc']))).toEqual([
      'registered text',
    ]);
    expect(reasonsOf(leaksOf(['{"broken": 8.23 BRL'], [], ['8.23']))).toEqual([
      'registered amount',
    ]);
  });

  it('never carries the value in the reason', () => {
    const leaks = leaksOf(
      [{ msg: 'player-abc paid 8.23', balance: 'x' }],
      ['player-abc'],
      ['8.23'],
    );

    expect(leaks.map((leak) => leak.reason).sort()).toEqual([
      'forbidden field balance',
      'registered amount',
      'registered text',
    ]);
    for (const leak of leaks) {
      expect(leak.reason).not.toContain('player-abc');
      expect(leak.reason).not.toContain('8.23');
    }
  });

  it('accepts clean lines', () => {
    const line = { level: 'info', time: 'now', msg: 'request completed', durationMs: 12 };

    expect(leaksOf([line, line], ['player-abc'], ['8.23'])).toEqual([]);
  });
});
