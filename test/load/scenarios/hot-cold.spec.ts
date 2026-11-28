import { describe, expect, test } from 'bun:test';
import { POOL_MAX_CONNECTIONS } from '../../../src/database/mikro-orm.config.ts';
import { MAX_CONCURRENCY } from '../support/args.ts';
import { COLD_CLIENTS, clientsOf, hotCold } from './hot-cold.ts';

describe('hot-cold plan', () => {
  test('a baseline of the cold clients alone, then the most clients the generator holds', () => {
    expect(hotCold.planConcurrency(1)).toEqual([COLD_CLIENTS, MAX_CONCURRENCY]);
    expect(hotCold.planConcurrency(3)).toEqual([COLD_CLIENTS, MAX_CONCURRENCY]);
  });

  test('on one instance the hot wallet alone has more requests in flight than the pool holds', () => {
    expect(clientsOf(MAX_CONCURRENCY).hot).toBeGreaterThan(POOL_MAX_CONNECTIONS);
  });
});

describe('clientsOf', () => {
  test('the cold clients come first and every other one is on the hot wallet', () => {
    expect(clientsOf(64)).toEqual({ cold: 4, hot: 60 });
    expect(clientsOf(16)).toEqual({ cold: 4, hot: 12 });
  });

  test('up to the cold clients there is no hot wallet: the baseline', () => {
    expect(clientsOf(4)).toEqual({ cold: 4, hot: 0 });
    expect(clientsOf(1)).toEqual({ cold: 1, hot: 0 });
  });
});
