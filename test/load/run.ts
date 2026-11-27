import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { DriverException } from '@mikro-orm/core';
import { ApiClient } from '../integration/api/support.ts';
import { createTestDatabase, type TestDatabase } from '../integration/support/database.ts';
import { integrationEnv } from '../integration/support/env.ts';
import { createTestQueues, type TestQueues } from '../integration/support/queues.ts';
import { waitForSessionsGone } from '../processes/support/database-sessions.ts';
import { SCENARIOS } from './scenarios/index.ts';
import type { ScenarioContext } from './scenarios/scenario.ts';
import {
  LoadArgsError,
  type LoadOptions,
  type PlannedBlock,
  parseLoadArgs,
  planBlocks,
  USAGE,
} from './support/args.ts';
import { collectEnvironment } from './support/environment.ts';
import {
  killAllLoadInstances,
  type LoadInstance,
  startedInstanceNames,
  startLoadInstances,
} from './support/instances.ts';
import { waitForQuiet } from './support/quiet.ts';
import { QUIET_TIMEOUT_MS, readDatabaseStats } from './support/repetition.ts';
import {
  type BlockReport,
  blockPassed,
  blockReport,
  type CheckResult,
  type LoadReport,
  type RepetitionReport,
  runFolderName,
  runPassed,
  writeReport,
} from './support/report.ts';
import { finalChecks } from './support/verify.ts';

// Entry of `bun run test:load`: options, a database and queues of the run's own, each instance
// group with its blocks, the checks of the whole database, the report and the exit code (0 when
// every check passed, 1 otherwise, 2 for invalid arguments). Everything the run created is
// removed at the end, also when it fails or is interrupted.

/** The redrive limit of the Compose setup, for the run's queues and its instances alike. */
const MAX_RECEIVE_COUNT = 10;
const EXIT_INTERRUPTED = 130;

interface RunResources {
  db?: TestDatabase;
  queues?: TestQueues;
}

const resources: RunResources = {};
let cleaning: Promise<void> | undefined;

/** Kills the instances, then deletes the queues and drops the database; runs once. */
function cleanup(): Promise<void> {
  cleaning ??= (async () => {
    const { db, queues } = resources;
    try {
      await killAllLoadInstances();
    } finally {
      try {
        // DROP DATABASE fails while a session of an instance is still open.
        if (db !== undefined) {
          await waitForSessionsGone(db, startedInstanceNames());
        }
      } finally {
        try {
          await queues?.delete();
        } finally {
          await db?.drop();
        }
      }
    }
  })();
  return cleaning;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    console.error(`${signal}: removing the instances, the queues and the database of the run`);
    cleanup()
      .catch((error: unknown) => console.error(`cleanup failed: ${describeFailure(error)}`))
      .finally(() => process.exit(EXIT_INTERRUPTED));
  });
}

/**
 * An error as the report and the console may show it: its name and our own message. A database
 * error shows only its name and code, since its message may quote the values of the query.
 */
function describeFailure(error: unknown): string {
  if (error instanceof DriverException) {
    const { code } = error as { code?: unknown };
    return typeof code === 'string' ? `${error.name} (${code})` : error.name;
  }
  if (error instanceof Error) {
    return `${error.name}: ${error.message}`.slice(0, 1_000);
  }
  return typeof error;
}

const milliseconds = (value: number): string => (Number.isFinite(value) ? value.toFixed(2) : '-');

/** One console line per block. */
function blockLine(block: BlockReport): string {
  const clients = block.concurrency === undefined ? '' : `, ${block.concurrency} clients`;
  const head = `${block.scenario}, ${block.instances} instances${clients}`;
  const failure = block.failure === undefined ? '' : ` (${block.failure})`;
  if (block.repetitions.length === 0) {
    return `${head}: did not run${failure}`;
  }
  const throughput = Number.isFinite(block.throughput.median)
    ? block.throughput.median.toFixed(0)
    : '-';
  const errors = Number.isFinite(block.errorRate.median)
    ? `${(block.errorRate.median * 100).toFixed(2)}%`
    : '-';
  return (
    `${head}: ${throughput} req/s, p50 ${milliseconds(block.p50.median)} ms, ` +
    `p99 ${milliseconds(block.p99.median)} ms, errors ${errors}, ` +
    `checks ${blockPassed(block) ? 'passed' : 'FAILED'}${failure}`
  );
}

async function runBlock(
  context: ScenarioContext,
  block: PlannedBlock,
  options: LoadOptions,
): Promise<BlockReport> {
  const scenario = SCENARIOS[block.scenario];
  const repetitions: RepetitionReport[] = [];
  let failure: string | undefined;
  for (let repetition = 1; repetition <= options.repetitions; repetition += 1) {
    try {
      repetitions.push(await scenario.runRepetition(context, block.concurrency, repetition));
    } catch (error) {
      failure = `repetition ${repetition}: ${describeFailure(error)}`;
      break;
    }
  }
  return blockReport({ ...block, repetitions, ...(failure === undefined ? {} : { failure }) });
}

async function run(options: LoadOptions): Promise<number> {
  const runId = Bun.randomUUIDv7().replaceAll('-', '').slice(-8);
  const startedAt = new Date();
  const runDir = path.resolve(options.outDir, runFolderName(startedAt, runId));
  const logDir = path.join(runDir, 'instances');
  await mkdir(logDir, { recursive: true });

  const db = await createTestDatabase();
  resources.db = db;
  const queues = await createTestQueues({ maxReceiveCount: MAX_RECEIVE_COUNT });
  resources.queues = queues;
  console.log(
    `run ${runId}: database ${db.name}, queues ${queues.names.queue} and the two beside it`,
  );

  const baseEnv = integrationEnv();
  const environment = await collectEnvironment(db, {
    logLevel: options.logLevel,
    sqsEndpoint: baseEnv.SQS_ENDPOINT ?? '',
    sqsMaxReceiveCount: MAX_RECEIVE_COUNT,
  });
  const instanceEnv = integrationEnv({
    NODE_ENV: 'production',
    DATABASE_NAME: db.name,
    ...queues.env,
    SQS_MAX_RECEIVE_COUNT: String(MAX_RECEIVE_COUNT),
    LOG_LEVEL: options.logLevel,
  });

  const plan = planBlocks(options, (scenario, instances) =>
    SCENARIOS[scenario].planConcurrency(instances),
  );
  const statsAtStart = await readDatabaseStats(db);
  const blocks: BlockReport[] = [];
  const groupChecks: CheckResult[] = [];
  for (const group of options.instanceGroups) {
    const groupBlocks = plan.filter((block) => block.instances === group);
    let instances: LoadInstance[];
    try {
      instances = await startLoadInstances(group, instanceEnv, logDir);
    } catch (error) {
      const failure = `the instances did not start: ${describeFailure(error)}`;
      for (const block of groupBlocks) {
        const report = blockReport({ ...block, repetitions: [], failure });
        blocks.push(report);
        console.log(blockLine(report));
      }
      continue;
    }
    const context: ScenarioContext = {
      runId,
      providerId: `load-${runId}`,
      db,
      queues,
      instances,
      apis: instances.map((instance) => new ApiClient(instance.baseUrl)),
      options,
    };
    for (const block of groupBlocks) {
      const report = await runBlock(context, block, options);
      blocks.push(report);
      console.log(blockLine(report));
    }
    try {
      await waitForQuiet(db, queues, QUIET_TIMEOUT_MS);
      groupChecks.push({ name: `quiet after the group of ${group} instances`, passed: true });
    } catch (error) {
      groupChecks.push({
        name: `quiet after the group of ${group} instances`,
        passed: false,
        detail: describeFailure(error),
      });
    }
    await Promise.all(instances.map((instance) => instance.kill()));
    await waitForSessionsGone(
      db,
      instances.map((instance) => instance.name),
    );
  }

  // Every instance has exited, so the counters of their sessions are all published.
  const statsAtEnd = await readDatabaseStats(db);
  const checks = [
    ...groupChecks,
    ...(await finalChecks(db, statsAtEnd.deadlocks - statsAtStart.deadlocks)),
  ];
  const report: LoadReport = {
    runId,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    environment,
    options,
    blocks,
    finalChecks: checks,
    passed: runPassed(blocks, checks),
  };
  const written = await writeReport(report, runDir);
  for (const check of checks.filter((final) => !final.passed)) {
    console.log(`final check failed: ${check.name}${check.detail ? ` (${check.detail})` : ''}`);
  }
  console.log(`report: ${written.markdown}`);
  console.log(report.passed ? 'passed' : 'FAILED');
  return report.passed ? 0 : 1;
}

async function main(): Promise<number> {
  let options: LoadOptions;
  try {
    options = parseLoadArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof LoadArgsError) {
      console.error(error.message);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }
  let code: number;
  try {
    code = await run(options);
  } catch (error) {
    console.error(`the run could not finish: ${describeFailure(error)}`);
    code = 1;
  }
  try {
    await cleanup();
  } catch (error) {
    // Something the run created may be left behind.
    console.error(`cleanup failed: ${describeFailure(error)}`);
    code = 1;
  }
  return code;
}

process.exit(await main());
