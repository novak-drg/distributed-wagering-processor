import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_OPTIONS,
  LoadArgsError,
  type PlanConcurrency,
  parseLoadArgs,
  planBlocks,
} from './args.ts';

function problemsOf(argv: readonly string[]): readonly string[] {
  try {
    parseLoadArgs(argv);
  } catch (error) {
    if (error instanceof LoadArgsError) {
      return error.problems;
    }
    throw error;
  }
  throw new Error('the arguments were accepted');
}

/**
 * The default plan: distinct with 1 and 32 clients on one instance, 64 clients on more; hot-cold
 * with 4 and 64 clients everywhere.
 */
const plan: PlanConcurrency = (scenario, instances) => {
  if (scenario === 'queue') {
    return undefined;
  }
  if (scenario === 'distinct') {
    return instances === 1 ? [1, 32] : [64];
  }
  if (scenario === 'hot-cold') {
    return [4, 64];
  }
  return instances === 1 ? [32] : [64];
};

describe('parseLoadArgs', () => {
  test('defaults without arguments', () => {
    expect(parseLoadArgs([])).toEqual({
      scenarios: ['distinct', 'hot', 'hot-cold', 'mixed', 'queue'],
      instanceGroups: [1, 3],
      durationSeconds: 8,
      warmupSeconds: 2,
      repetitions: 3,
      messages: 2000,
      seed: 1,
      logLevel: 'info',
      outDir: 'load-results',
    });
  });

  test('--quick shortens the plan', () => {
    expect(parseLoadArgs(['--quick'])).toEqual({
      ...DEFAULT_OPTIONS,
      repetitions: 1,
      durationSeconds: 4,
      warmupSeconds: 2,
      messages: 500,
    });
  });

  test('an option given explicitly wins over --quick', () => {
    const options = parseLoadArgs(['--repetitions', '2', '--quick']);
    expect(options.repetitions).toBe(2);
    expect(options.durationSeconds).toBe(4);
  });

  test('reads every option', () => {
    expect(
      parseLoadArgs([
        '--scenarios',
        'queue,distinct',
        '--instances=3,1',
        '--concurrency',
        '64',
        '--duration',
        '10',
        '--warmup',
        '0',
        '--repetitions',
        '5',
        '--messages',
        '100',
        '--seed',
        '42',
        '--log-level',
        'warn',
        '--out',
        'elsewhere',
      ]),
    ).toEqual({
      scenarios: ['queue', 'distinct'],
      instanceGroups: [3, 1],
      concurrency: 64,
      durationSeconds: 10,
      warmupSeconds: 0,
      repetitions: 5,
      messages: 100,
      seed: 42,
      logLevel: 'warn',
      outDir: 'elsewhere',
    });
  });

  test('lists every problem together', () => {
    expect(
      problemsOf([
        '--concurrency',
        '65',
        '--instances',
        '1,4',
        '--scenarios',
        'distinct,cold',
        '--bogus',
        '--duration',
        '2.5',
      ]),
    ).toEqual([
      'unknown option --bogus',
      '--scenarios has unknown scenarios (known: distinct, hot, hot-cold, mixed, queue)',
      '--instances must list whole numbers from 1 to 3',
      '--duration must be a whole number from 1 to 3600',
      '--concurrency must be a whole number from 1 to 64',
    ]);
  });

  test('refuses a concurrency of 0 and of 65', () => {
    expect(problemsOf(['--concurrency', '0'])).toEqual([
      '--concurrency must be a whole number from 1 to 64',
    ]);
    expect(problemsOf(['--concurrency', '65'])).toEqual([
      '--concurrency must be a whole number from 1 to 64',
    ]);
  });

  test('refuses numbers that are not whole', () => {
    for (const text of ['1.5', '-1', '1e3', 'ten', '0x10']) {
      expect(problemsOf(['--repetitions', text])).toEqual([
        '--repetitions must be a whole number from 1 to 100',
      ]);
    }
  });

  test('refuses a missing value, a repeated option, a positional and a short option', () => {
    expect(problemsOf(['--duration'])).toEqual(['--duration needs a value']);
    expect(problemsOf(['--duration', '--quick'])).toEqual(['--duration needs a value']);
    expect(problemsOf(['--seed', '1', '--seed', '2'])).toEqual(['--seed is given more than once']);
    expect(problemsOf(['distinct'])).toEqual(['positional arguments are not accepted']);
    expect(problemsOf(['-q'])).toEqual(['unknown option -q']);
    expect(problemsOf(['--quick=yes'])).toEqual(['--quick takes no value']);
  });

  test('refuses repeated and empty list items and an unknown log level', () => {
    expect(problemsOf(['--scenarios', 'hot,hot'])).toEqual([
      '--scenarios lists an item more than once',
    ]);
    expect(problemsOf(['--instances', '1,,3'])).toEqual([
      '--instances must be a comma-separated list without empty items',
    ]);
    expect(problemsOf(['--log-level', 'debug'])).toEqual(['--log-level must be info or warn']);
  });
});

describe('planBlocks', () => {
  test('runs every scenario on each instance group, in order', () => {
    expect(planBlocks(DEFAULT_OPTIONS, plan)).toEqual([
      { scenario: 'distinct', instances: 1, concurrency: 1 },
      { scenario: 'distinct', instances: 1, concurrency: 32 },
      { scenario: 'hot', instances: 1, concurrency: 32 },
      { scenario: 'hot-cold', instances: 1, concurrency: 4 },
      { scenario: 'hot-cold', instances: 1, concurrency: 64 },
      { scenario: 'mixed', instances: 1, concurrency: 32 },
      { scenario: 'queue', instances: 1 },
      { scenario: 'distinct', instances: 3, concurrency: 64 },
      { scenario: 'hot', instances: 3, concurrency: 64 },
      { scenario: 'hot-cold', instances: 3, concurrency: 4 },
      { scenario: 'hot-cold', instances: 3, concurrency: 64 },
      { scenario: 'mixed', instances: 3, concurrency: 64 },
      { scenario: 'queue', instances: 3 },
    ]);
  });

  test('--concurrency removes the 1-client and baseline blocks and sets every HTTP block', () => {
    expect(planBlocks(parseLoadArgs(['--concurrency', '16']), plan)).toEqual([
      { scenario: 'distinct', instances: 1, concurrency: 16 },
      { scenario: 'hot', instances: 1, concurrency: 16 },
      { scenario: 'hot-cold', instances: 1, concurrency: 16 },
      { scenario: 'mixed', instances: 1, concurrency: 16 },
      { scenario: 'queue', instances: 1 },
      { scenario: 'distinct', instances: 3, concurrency: 16 },
      { scenario: 'hot', instances: 3, concurrency: 16 },
      { scenario: 'hot-cold', instances: 3, concurrency: 16 },
      { scenario: 'mixed', instances: 3, concurrency: 16 },
      { scenario: 'queue', instances: 3 },
    ]);
  });
});
