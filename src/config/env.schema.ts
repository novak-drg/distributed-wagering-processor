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

/**
 * Connections per instance when DATABASE_POOL_MAX is absent. With the connection of the metrics
 * gauges and the one of the readiness check, an instance holds 22 and three instances 66, below
 * PostgreSQL's default max_connections of 100.
 */
export const DEFAULT_DATABASE_POOL_MAX = 20;

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
const NODE_ENVS = ['development', 'test', 'production'] as const;
// Required, with no default: an unauthenticated API has to be asked for explicitly.
const AUTH_MODES = ['anonymous', 'oidc'] as const;

/** The OIDC variables that must hold a URL when AUTH_MODE is oidc. */
const OIDC_URL_VARIABLES = ['OIDC_ISSUER', 'OIDC_JWKS_URL'] as const;

/** Why an OIDC URL is refused, or undefined when it is fine; never the value itself. */
function oidcUrlProblem(value: string | undefined): string | undefined {
  if (value === undefined || value === '') {
    return 'is required when AUTH_MODE is oidc';
  }
  if (!URL.canParse(value)) {
    return 'must be a valid URL';
  }
  const url = new URL(value);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'must be an http or https URL';
  }
  // The issuer is written in the startup line: a credential has no place in either URL.
  if (url.username !== '' || url.password !== '') {
    return 'must not hold credentials';
  }
  return undefined;
}

const envSchema = z
  .object({
    NODE_ENV: z.enum(NODE_ENVS, { error: `must be one of: ${NODE_ENVS.join(', ')}` }),
    PORT: integerVar(1, 65535),
    LOG_LEVEL: z.enum(LOG_LEVELS, { error: `must be one of: ${LOG_LEVELS.join(', ')}` }),
    SERVICE_NAME: requiredString,
    DATABASE_HOST: requiredString,
    DATABASE_PORT: integerVar(1, 65535),
    DATABASE_NAME: requiredString,
    DATABASE_USER: requiredString,
    DATABASE_PASSWORD: requiredString,
    // Optional: absent means DEFAULT_DATABASE_POOL_MAX.
    DATABASE_POOL_MAX: integerVar(1, 100).optional(),
    AWS_REGION: requiredString,
    AWS_ACCESS_KEY_ID: requiredString,
    AWS_SECRET_ACCESS_KEY: requiredString,
    SQS_ENDPOINT: urlVar,
    SQS_WAGER_QUEUE_NAME: requiredString,
    SQS_WAGER_DLQ_NAME: requiredString,
    SQS_EVENTS_QUEUE_NAME: requiredString,
    // SQS accepts a maxReceiveCount between 1 and 1000. The wager queue's redrive policy gets twice
    // this limit, capped at 1000 (redriveMaxReceiveCount): above 500 the room between the two
    // shrinks, and at 1000 there is none, so the receives that are not evaluations (the releases
    // of a stop, the deliveries a crash left) can take a message to the broker's limit, and the
    // DLQ without a reason, before the consumer's.
    SQS_MAX_RECEIVE_COUNT: integerVar(1, 1000),
    // Optional: absent or empty turns tracing off.
    OTEL_EXPORTER_OTLP_ENDPOINT: optionalHttpUrlVar,
    AUTH_MODE: z.enum(AUTH_MODES, { error: `must be one of: ${AUTH_MODES.join(', ')}` }),
    // Read only when AUTH_MODE is oidc.
    OIDC_ISSUER: z.string().optional(),
    OIDC_AUDIENCE: z.string().optional(),
    OIDC_JWKS_URL: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.AUTH_MODE !== 'oidc') {
      return;
    }
    for (const name of OIDC_URL_VARIABLES) {
      const problem = oidcUrlProblem(env[name]);
      if (problem !== undefined) {
        ctx.addIssue({ code: 'custom', path: [name], message: problem });
      }
    }
    if (env.OIDC_AUDIENCE === undefined || env.OIDC_AUDIENCE === '') {
      ctx.addIssue({
        code: 'custom',
        path: ['OIDC_AUDIENCE'],
        message: 'is required when AUTH_MODE is oidc',
      });
    }
  });

type Env = z.output<typeof envSchema>;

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
  /** The ORM's connection pool of this instance. */
  readonly databasePool: {
    readonly maxConnections: number;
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
  /** How HTTP callers are authenticated: nobody (anonymous) or by an OIDC access token. */
  readonly auth:
    | { readonly mode: 'anonymous' }
    | {
        readonly mode: 'oidc';
        /** The `iss` the identity provider writes in its tokens. */
        readonly issuer: string;
        /** What `aud` must contain: this API. */
        readonly audience: string;
        /** Where the identity provider's signing keys are fetched. */
        readonly jwksUrl: string;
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

/** The authentication settings of a parsed environment; the schema already refused oidc without its variables. */
function authConfig(e: Env): AppConfig['auth'] {
  if (e.AUTH_MODE === 'anonymous') {
    return { mode: 'anonymous' };
  }
  const { OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience, OIDC_JWKS_URL: jwksUrl } = e;
  if (issuer === undefined || audience === undefined || jwksUrl === undefined) {
    throw new ConfigError(['AUTH_MODE: oidc needs OIDC_ISSUER, OIDC_AUDIENCE and OIDC_JWKS_URL']);
  }
  return { mode: 'oidc', issuer, audience, jwksUrl };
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
    databasePool: { maxConnections: e.DATABASE_POOL_MAX ?? DEFAULT_DATABASE_POOL_MAX },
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
    auth: authConfig(e),
  };
}
