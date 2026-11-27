import os from 'node:os';
import path from 'node:path';
import {
  POOL_ACQUIRE_TIMEOUT_MS,
  POOL_MAX_CONNECTIONS,
} from '../../../src/database/mikro-orm.config.ts';
import {
  DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  type TransactionRunnerOptions,
} from '../../../src/database/mikro-orm-transaction-runner.ts';
import { DEFAULT_WORKERS_OPTIONS } from '../../../src/workers/workers.options.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import { PROJECT_ROOT } from './instances.ts';
import { percentile } from './stats.ts';

// Where the numbers come from: machine, runtimes, services, code and configuration. No secret and
// nothing of other projects: Docker gives its own version and resources and a container count.

export interface DockerInfo {
  readonly serverVersion: string;
  /** CPUs and memory of the daemon: the Docker Desktop VM on Windows and macOS. */
  readonly cpus: number;
  readonly memoryBytes: number;
  readonly operatingSystem: string;
}

export interface EnvironmentRecord {
  readonly os: { readonly platform: string; readonly release: string; readonly arch: string };
  readonly cpu: { readonly model: string; readonly logicalCores: number };
  readonly memoryBytes: number;
  readonly bun: { readonly version: string; readonly revision: string };
  /** null when `docker info` failed. */
  readonly docker: DockerInfo | null;
  /** `docker ps -q` counted; null when the command failed. */
  readonly runningContainers: number | null;
  readonly postgres: { readonly version: string; readonly maxConnections: number };
  /** The version in MiniStack's health answer; null when it gave none. */
  readonly ministackVersion: string | null;
  readonly code: {
    /** `git rev-parse HEAD`; null outside a git checkout. */
    readonly commit: string | null;
    /** Whether `git status --porcelain` listed anything; null outside a git checkout. */
    readonly uncommittedChanges: boolean | null;
  };
  /** Versions of the main libraries, as package.json pins them. */
  readonly versions: Readonly<Record<string, string>>;
  readonly configuration: {
    readonly poolMaxConnections: number;
    readonly poolAcquireTimeoutMs: number;
    readonly transactionRunner: TransactionRunnerOptions;
    readonly outboxPublisher: { readonly batchSize: number; readonly idleDelayMs: number };
    readonly consumer: { readonly maxMessages: number; readonly waitTimeSeconds: number };
    readonly instanceLogLevel: string;
    readonly sqsMaxReceiveCount: number;
  };
  /** Median of sequential `SELECT 1` from this process through the ORM, in milliseconds. */
  readonly databaseRoundTripMs: number;
}

export interface EnvironmentOptions {
  /** LOG_LEVEL of the instances. */
  readonly logLevel: string;
  readonly sqsEndpoint: string;
  readonly sqsMaxReceiveCount: number;
}

const COMMAND_TIMEOUT_MS = 10_000;
const ROUND_TRIPS = 200;
const LIBRARIES = ['@nestjs/core', '@mikro-orm/core', 'pg', '@aws-sdk/client-sqs'] as const;

/** stdout of a command run in the repository, trimmed; null when it failed or took too long. */
async function commandOutput(command: readonly string[]): Promise<string | null> {
  try {
    const child = Bun.spawn([...command], {
      cwd: PROJECT_ROOT,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), COMMAND_TIMEOUT_MS);
    try {
      const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      return code === 0 ? text.trim() : null;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}

async function dockerInfo(): Promise<DockerInfo | null> {
  const text = await commandOutput([
    'docker',
    'info',
    '--format',
    '{{.ServerVersion}} {{.NCPU}} {{.MemTotal}} {{.OperatingSystem}}',
  ]);
  const [serverVersion, cpus, memory, ...system] = text?.split(' ') ?? [];
  if (serverVersion === undefined || cpus === undefined || memory === undefined) {
    return null;
  }
  return {
    serverVersion,
    cpus: Number(cpus),
    memoryBytes: Number(memory),
    operatingSystem: system.join(' '),
  };
}

async function runningContainers(): Promise<number | null> {
  const text = await commandOutput(['docker', 'ps', '-q']);
  return text === null ? null : text.split('\n').filter((line) => line.trim() !== '').length;
}

async function ministackVersion(sqsEndpoint: string): Promise<string | null> {
  try {
    const response = await fetch(new URL('/_ministack/health', sqsEndpoint), {
      signal: AbortSignal.timeout(COMMAND_TIMEOUT_MS),
    });
    const body = (await response.json()) as { version?: unknown };
    return typeof body.version === 'string' ? body.version : null;
  } catch {
    return null;
  }
}

async function libraryVersions(): Promise<Record<string, string>> {
  const manifest = (await Bun.file(path.join(PROJECT_ROOT, 'package.json')).json()) as {
    dependencies?: Record<string, string>;
  };
  return Object.fromEntries(
    LIBRARIES.map((name) => [name, manifest.dependencies?.[name] ?? 'not found']),
  );
}

async function postgresInfo(db: TestDatabase): Promise<EnvironmentRecord['postgres']> {
  const [row] = await db.sql<{ version: string; maxConnections: string }>(
    `SELECT version() AS version, current_setting('max_connections') AS "maxConnections"`,
  );
  if (row === undefined) {
    throw new Error('PostgreSQL returned no version');
  }
  return { version: row.version, maxConnections: Number(row.maxConnections) };
}

async function databaseRoundTripMs(db: TestDatabase): Promise<number> {
  const samples = new Float64Array(ROUND_TRIPS);
  for (let index = 0; index < ROUND_TRIPS; index += 1) {
    const start = performance.now();
    await db.sql('SELECT 1');
    samples[index] = performance.now() - start;
  }
  return percentile(samples.sort(), 0.5) ?? Number.NaN;
}

/** The environment record of a run, read once at its start. */
export async function collectEnvironment(
  db: TestDatabase,
  options: EnvironmentOptions,
): Promise<EnvironmentRecord> {
  const [docker, containers, postgres, ministack, commit, status, versions] = await Promise.all([
    dockerInfo(),
    runningContainers(),
    postgresInfo(db),
    ministackVersion(options.sqsEndpoint),
    commandOutput(['git', 'rev-parse', 'HEAD']),
    commandOutput(['git', 'status', '--porcelain']),
    libraryVersions(),
  ]);
  const roundTrip = await databaseRoundTripMs(db);
  const { consumer, outboxPublisher } = DEFAULT_WORKERS_OPTIONS;
  return {
    os: { platform: process.platform, release: os.release(), arch: process.arch },
    cpu: {
      model: os.cpus()[0]?.model.trim() ?? 'unknown',
      logicalCores: os.availableParallelism(),
    },
    memoryBytes: os.totalmem(),
    bun: { version: Bun.version, revision: Bun.revision },
    docker,
    runningContainers: containers,
    postgres,
    ministackVersion: ministack,
    code: { commit, uncommittedChanges: status === null ? null : status !== '' },
    versions,
    configuration: {
      poolMaxConnections: POOL_MAX_CONNECTIONS,
      poolAcquireTimeoutMs: POOL_ACQUIRE_TIMEOUT_MS,
      transactionRunner: DEFAULT_TRANSACTION_RUNNER_OPTIONS,
      outboxPublisher: {
        batchSize: outboxPublisher.batchSize,
        idleDelayMs: outboxPublisher.idleDelayMs,
      },
      consumer: { maxMessages: consumer.maxMessages, waitTimeSeconds: consumer.waitTimeSeconds },
      instanceLogLevel: options.logLevel,
      sqsMaxReceiveCount: options.sqsMaxReceiveCount,
    },
    databaseRoundTripMs: roundTrip,
  };
}
