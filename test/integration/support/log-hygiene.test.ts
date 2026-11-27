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
    expect(reasonsOf(leaksOf([{ msg: 'x', detail: { inner: { playerId: 'p' } } }]))).toEqual([
      'forbidden field playerId',
    ]);
    expect(reasonsOf(leaksOf([{ msg: 'x', items: [{ ok: true }, { money: {} }] }]))).toEqual([
      'forbidden field money',
    ]);
  });

  it('does not accuse an amount inside a bigger number', () => {
    expect(leaksOf([{ msg: 'driver pg@18.237 loaded' }], [], ['8.23'])).toEqual([]);
    expect(leaksOf([{ msg: 'took 1008.23 ms' }], [], ['8.23'])).toEqual([]);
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

  it('does not take a JSON number for an amount', () => {
    expect(leaksOf([{ msg: 'x', durationMs: 8.23, count: 8.23 }], [], ['8.23'])).toEqual([]);
  });

  it('finds a registered text inside the stack: texts are looked for in the whole line', () => {
    const line = { level: 'error', stack: 'Error at player-abc', msg: 'failed' };

    expect(reasonsOf(leaksOf([line], ['player-abc']))).toEqual(['registered text']);
  });

  it('finds an amount in the stack of a nested error', () => {
    const line = { msg: 'failed', err: { stack: 'Error: debited 8.23 BRL' } };

    expect(reasonsOf(leaksOf([line], [], ['8.23']))).toEqual(['registered amount']);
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
