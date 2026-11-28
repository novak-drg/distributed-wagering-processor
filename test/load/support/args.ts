import { parseArgs } from 'node:util';

export type ScenarioName = 'distinct' | 'hot' | 'hot-cold' | 'mixed' | 'queue';

export const SCENARIO_NAMES: readonly ScenarioName[] = [
  'distinct',
  'hot',
  'hot-cold',
  'mixed',
  'queue',
];

/** Concurrent requests one generator process keeps without churning connections. */
export const MAX_CONCURRENCY = 64;

/** Instances of one group: one to three processes of the application. */
export const MAX_INSTANCES = 3;

export interface LoadOptions {
  readonly scenarios: readonly ScenarioName[];
  /** Each between 1 and 3, in the order given. */
  readonly instanceGroups: readonly number[];
  /** Clients of every HTTP block when given; otherwise the plan's. */
  readonly concurrency?: number;
  readonly durationSeconds: number;
  readonly warmupSeconds: number;
  readonly repetitions: number;
  readonly messages: number;
  readonly seed: number;
  readonly logLevel: 'info' | 'warn';
  readonly outDir: string;
}

export const DEFAULT_OPTIONS: LoadOptions = {
  scenarios: SCENARIO_NAMES,
  instanceGroups: [1, 3],
  durationSeconds: 8,
  warmupSeconds: 2,
  repetitions: 3,
  messages: 2000,
  seed: 1,
  logLevel: 'info',
  outDir: 'load-results',
};

/** What --quick changes; an option given explicitly still wins. */
export const QUICK_OPTIONS = {
  repetitions: 1,
  durationSeconds: 4,
  warmupSeconds: 2,
  messages: 500,
} as const satisfies Partial<LoadOptions>;

export const USAGE = `bun run test:load -- [options]
  --scenarios distinct,hot,hot-cold,mixed,queue
                                         scenarios to run (default: all five)
  --instances 1,3                        instance groups (default: 1,3; each 1 to 3)
  --concurrency <n>                      clients of every HTTP block (default: the plan's; 1 to 64)
  --duration <seconds>                   measured window of one repetition (default: 8)
  --warmup <seconds>                     unmeasured requests before the window (default: 2)
  --repetitions <n>                      repetitions of every block (default: 3)
  --messages <n>                         messages of one queue repetition (default: 2000)
  --seed <n>                             seed of the mixed scenario's choices (default: 1)
  --log-level info|warn                  LOG_LEVEL of the instances (default: info)
  --out <dir>                            where the run folder is written (default: load-results)
  --quick                                repetitions 1, duration 4, warmup 2, messages 500`;

export class LoadArgsError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid arguments:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'LoadArgsError';
  }
}

const STRING_OPTIONS = [
  'scenarios',
  'instances',
  'concurrency',
  'duration',
  'warmup',
  'repetitions',
  'messages',
  'seed',
  'log-level',
  'out',
] as const;
type StringOption = (typeof STRING_OPTIONS)[number];

const PARSE_OPTIONS = {
  ...Object.fromEntries(STRING_OPTIONS.map((name) => [name, { type: 'string' as const }])),
  quick: { type: 'boolean' as const },
};

const isStringOption = (name: string): name is StringOption =>
  (STRING_OPTIONS as readonly string[]).includes(name);

/** A whole number written in plain decimal digits, between `min` and `max`. */
function wholeNumber(
  problems: string[],
  option: string,
  text: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    problems.push(`--${option} must be a whole number from ${min} to ${max}`);
    return undefined;
  }
  return value;
}

/** The comma-separated items of a list option, each once. */
function listItems(problems: string[], option: string, text: string): string[] {
  const items = text.split(',').map((item) => item.trim());
  if (items.some((item) => item === '')) {
    problems.push(`--${option} must be a comma-separated list without empty items`);
  }
  const present = items.filter((item) => item !== '');
  if (new Set(present).size !== present.length) {
    problems.push(`--${option} lists an item more than once`);
  }
  return present;
}

function scenariosOf(problems: string[], text: string | undefined): ScenarioName[] | undefined {
  if (text === undefined) {
    return undefined;
  }
  const items = listItems(problems, 'scenarios', text);
  const unknown = items.filter((item) => !(SCENARIO_NAMES as readonly string[]).includes(item));
  if (unknown.length > 0) {
    problems.push(`--scenarios has unknown scenarios (known: ${SCENARIO_NAMES.join(', ')})`);
  }
  return items.length === 0 ? undefined : (items as ScenarioName[]);
}

function instanceGroupsOf(problems: string[], text: string | undefined): number[] | undefined {
  if (text === undefined) {
    return undefined;
  }
  const items = listItems(problems, 'instances', text);
  if (items.some((item) => !/^[1-9]$/.test(item) || Number(item) > MAX_INSTANCES)) {
    problems.push(`--instances must list whole numbers from 1 to ${MAX_INSTANCES}`);
  }
  return items.length === 0 ? undefined : items.map(Number);
}

/**
 * The options of `argv` (process.argv without the first two); throws LoadArgsError listing every
 * problem. node:util parseArgs reads the tokens without strict mode, so an unknown option is one
 * problem among the others instead of the only one reported.
 */
export function parseLoadArgs(argv: readonly string[]): LoadOptions {
  const { tokens } = parseArgs({
    args: [...argv],
    options: PARSE_OPTIONS,
    strict: false,
    allowPositionals: true,
    tokens: true,
  });
  const problems: string[] = [];
  const given = new Map<StringOption, string>();
  let quick = false;
  if (tokens.some((token) => token.kind === 'positional')) {
    problems.push('positional arguments are not accepted');
  }
  for (const token of tokens) {
    if (token.kind === 'positional') {
      continue;
    }
    if (token.kind === 'option-terminator') {
      continue;
    }
    if (token.name === 'quick' && token.rawName === '--quick') {
      if (token.value !== undefined) {
        problems.push('--quick takes no value');
      }
      quick = true;
      continue;
    }
    if (!isStringOption(token.name) || token.rawName !== `--${token.name}`) {
      problems.push(`unknown option ${token.rawName}`);
      continue;
    }
    if (given.has(token.name)) {
      problems.push(`--${token.name} is given more than once`);
      continue;
    }
    if (token.value === undefined || token.value === '' || token.value.startsWith('--')) {
      problems.push(`--${token.name} needs a value`);
      continue;
    }
    given.set(token.name, token.value);
  }

  const base: LoadOptions = quick ? { ...DEFAULT_OPTIONS, ...QUICK_OPTIONS } : DEFAULT_OPTIONS;
  const logLevel = given.get('log-level');
  if (logLevel !== undefined && logLevel !== 'info' && logLevel !== 'warn') {
    problems.push('--log-level must be info or warn');
  }
  const options: LoadOptions = {
    scenarios: scenariosOf(problems, given.get('scenarios')) ?? base.scenarios,
    instanceGroups: instanceGroupsOf(problems, given.get('instances')) ?? base.instanceGroups,
    durationSeconds:
      wholeNumber(problems, 'duration', given.get('duration'), 1, 3600) ?? base.durationSeconds,
    warmupSeconds:
      wholeNumber(problems, 'warmup', given.get('warmup'), 0, 600) ?? base.warmupSeconds,
    repetitions:
      wholeNumber(problems, 'repetitions', given.get('repetitions'), 1, 100) ?? base.repetitions,
    messages: wholeNumber(problems, 'messages', given.get('messages'), 1, 100_000) ?? base.messages,
    seed: wholeNumber(problems, 'seed', given.get('seed'), 0, 1_000_000) ?? base.seed,
    logLevel: logLevel === 'warn' ? 'warn' : base.logLevel,
    outDir: given.get('out') ?? base.outDir,
  };
  const concurrency = wholeNumber(
    problems,
    'concurrency',
    given.get('concurrency'),
    1,
    MAX_CONCURRENCY,
  );
  if (problems.length > 0) {
    throw new LoadArgsError(problems);
  }
  return concurrency === undefined ? options : { ...options, concurrency };
}

/** One block of the plan: a scenario on a group of instances, with its clients. */
export interface PlannedBlock {
  readonly scenario: ScenarioName;
  readonly instances: number;
  /** Clients of an HTTP block; absent for the queue scenario. */
  readonly concurrency?: number;
}

/** A scenario's own clients for a group of instances; undefined for the queue scenario. */
export type PlanConcurrency = (
  scenario: ScenarioName,
  instances: number,
) => readonly number[] | undefined;

/**
 * Every block of the run, in order: per instance group, per scenario, one block per number of
 * clients. With --concurrency, every HTTP block uses that number, so the plan's 1-client block
 * (there to measure a request without a queue) and the hot-cold baseline are left out.
 */
export function planBlocks(options: LoadOptions, planConcurrency: PlanConcurrency): PlannedBlock[] {
  const blocks: PlannedBlock[] = [];
  for (const instances of options.instanceGroups) {
    for (const scenario of options.scenarios) {
      const plan = planConcurrency(scenario, instances);
      if (plan === undefined) {
        blocks.push({ scenario, instances });
        continue;
      }
      const clients = options.concurrency === undefined ? plan : [options.concurrency];
      for (const concurrency of clients) {
        blocks.push({ scenario, instances, concurrency });
      }
    }
  }
  return blocks;
}
