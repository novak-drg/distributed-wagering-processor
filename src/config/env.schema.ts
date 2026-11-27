import { z } from 'zod';

const requiredString = z.string({ error: 'is required' }).min(1, 'must not be empty');

const integerVar = (min: number, max: number) =>
  z
    .string({ error: 'is required' })
    .regex(/^\d+$/, 'must be an integer')
    .transform(Number)
    .pipe(z.number().min(min, `must be >= ${min}`).max(max, `must be <= ${max}`));

const urlVar = requiredString.refine((value) => URL.canParse(value), 'must be a valid URL');

/** An http(s) URL: a value such as "collector:4318" parses as a URL with its own scheme. */
function isHttpUrl(value: string): boolean {
  const protocol = URL.parse(value)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

const optionalHttpUrlVar = z
  .string()
  .optional()
  .refine(
    (value) => value === undefined || value === '' || isHttpUrl(value),
    'must be empty or an http(s) URL',
  );

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const NODE_ENVS = ['development', 'test', 'production'] as const;

const envSchema = z.object({
  NODE_ENV: z.enum(NODE_ENVS, { error: `must be one of: ${NODE_ENVS.join(', ')}` }),
  PORT: integerVar(1, 65535),
  LOG_LEVEL: z.enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` }),
  SERVICE_NAME: requiredString,
  DATABASE_HOST: requiredString,
  DATABASE_PORT: integerVar(1, 65535),
  DATABASE_NAME: requiredString,
  DATABASE_USER: requiredString,
  DATABASE_PASSWORD: requiredString,
  AWS_REGION: requiredString,
  AWS_ACCESS_KEY_ID: requiredString,
  AWS_SECRET_ACCESS_KEY: requiredString,
  SQS_ENDPOINT: urlVar,
  SQS_WAGER_QUEUE_NAME: requiredString,
  SQS_WAGER_DLQ_NAME: requiredString,
  SQS_EVENTS_QUEUE_NAME: requiredString,
  // SQS accepts a maxReceiveCount between 1 and 1000.
  SQS_MAX_RECEIVE_COUNT: integerVar(1, 1000),
  // Optional: absent or empty turns tracing off.
  OTEL_EXPORTER_OTLP_ENDPOINT: optionalHttpUrlVar,
});

export interface AppConfig {
  readonly nodeEnv: (typeof NODE_ENVS)[number];
  readonly port: number;
  readonly logLevel: (typeof LOG_LEVELS)[number];
  readonly serviceName: string;
  readonly database: {
    readonly host: string;
    readonly port: number;
    readonly name: string;
    readonly user: string;
    readonly password: string;
  };
  readonly aws: {
    readonly region: string;
    readonly accessKeyId: string;
    readonly secretAccessKey: string;
  };
  readonly sqs: {
    readonly endpoint: string;
    readonly wagerQueueName: string;
    readonly wagerDlqName: string;
    /** Where the outbox publisher sends the integration events. */
    readonly eventsQueueName: string;
    readonly maxReceiveCount: number;
  };
  /** OpenTelemetry tracing: off unless an OTLP endpoint is configured. */
  readonly tracing:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        /** Base URL of the OTLP/HTTP collector, without a trailing slash. */
        readonly otlpEndpoint: string;
      };
}

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n${problems.map((problem) => `  - ${problem}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * The three queues must be three: a dead-letter queue equal to its source would send a message
 * back to where it failed forever, and an events queue equal to the wager queue would feed the
 * consumer its own events.
 */
const DISTINCT_QUEUE_NAMES = [
  'SQS_WAGER_QUEUE_NAME',
  'SQS_WAGER_DLQ_NAME',
  'SQS_EVENTS_QUEUE_NAME',
] as const;

/** One problem per variable that repeats the name of a queue listed before it. */
function repeatedQueueNames(env: Record<string, string | undefined>): string[] {
  const problems: string[] = [];
  DISTINCT_QUEUE_NAMES.forEach((variable, index) => {
    const name = env[variable];
    const earlier = DISTINCT_QUEUE_NAMES.slice(0, index).find(
      (other) => name !== undefined && name !== '' && env[other] === name,
    );
    if (earlier !== undefined) {
      problems.push(`${variable}: must differ from ${earlier}`);
    }
  });
  return problems;
}

/**
 * Parses the environment into a typed config. Failure reports every offending variable name with
 * its reason in a single error; values are never included, since several variables are secrets.
 */
export function loadConfig(env: Record<string, string | undefined>): AppConfig {
  const result = envSchema.safeParse(env);
  const problems = [
    ...(result.success
      ? []
      : result.error.issues.map(
          (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
        )),
    ...repeatedQueueNames(env),
  ];
  if (!result.success || problems.length > 0) {
    throw new ConfigError(problems);
  }
  const e = result.data;
  return {
    nodeEnv: e.NODE_ENV,
    port: e.PORT,
    logLevel: e.LOG_LEVEL,
    serviceName: e.SERVICE_NAME,
    database: {
      host: e.DATABASE_HOST,
      port: e.DATABASE_PORT,
      name: e.DATABASE_NAME,
      user: e.DATABASE_USER,
      password: e.DATABASE_PASSWORD,
    },
    aws: {
      region: e.AWS_REGION,
      accessKeyId: e.AWS_ACCESS_KEY_ID,
      secretAccessKey: e.AWS_SECRET_ACCESS_KEY,
    },
    sqs: {
      endpoint: e.SQS_ENDPOINT,
      wagerQueueName: e.SQS_WAGER_QUEUE_NAME,
      wagerDlqName: e.SQS_WAGER_DLQ_NAME,
      eventsQueueName: e.SQS_EVENTS_QUEUE_NAME,
      maxReceiveCount: e.SQS_MAX_RECEIVE_COUNT,
    },
    tracing: e.OTEL_EXPORTER_OTLP_ENDPOINT
      ? { enabled: true, otlpEndpoint: e.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, '') }
      : { enabled: false },
  };
}
