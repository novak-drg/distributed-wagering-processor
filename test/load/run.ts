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
import { freshEventsQueue } from './support/events-queue.ts';
import {
  killAllLoadInstances,
  type LoadInstance,
  startedInstanceNames,
  startLoadInstances,
} from './support/instances.ts';
import { QUIET_LIMITS, waitForQuiet } from './support/quiet.ts';
import { readDatabaseStats } from './support/repetition.ts';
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

// Entry of `bun run test:load`: options, a database of the run's own, each instance group with
// queues of its own and its blocks, the checks of the whole database, the report and the exit code
// (0 when every check passed, 1 otherwise, 2 for invalid arguments). Everything the run created is
// removed at the end, also when it fails or is interrupted.
//
// Each group gets new queues: a long poll an instance of the previous group left open when it was
// killed keeps being served by the broker, which hands it messages that then stay invisible for
// the whole visibility timeout. Queues nobody polled before cannot have such a reader. Between the
// repetitions of a group its events queue is recreated (support/events-queue.ts).

/** The redrive limit of the Compose setup, for the run's queues and its instances alike. */
const MAX_RECEIVE_COUNT = 10;
const EXIT_INTERRUPTED = 130;

interface RunResources {
  db?: TestDatabase;
  /** The queues of the instance group running now. */
  queues?: TestQueues;
}

const resources: RunResources = {};
let cleaning: Promise<void> | undefined;

/** Deletes the queues of the group that just ended; cleanup() deletes them if this never runs. */
async function deleteGroupQueues(): Promise<void> {
  const { queues } = resources;
  resources.queues = undefined;
  await queues?.delete();
}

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

type RequestSpreads = Pick<BlockReport, 'throughput' | 'p50' | 'p99' | 'errorRate'>;

const median = (spread: { median: number }, digits: number): string =>
  Number.isFinite(spread.median) ? spread.median.toFixed(digits) : '-';

/** Median throughput, p50, p99 and error rate of a block's requests. */
function requestsText(spreads: RequestSpreads, unit: string): string {
  const share = Number.isFinite(spreads.errorRate.median)
    ? `${(spreads.errorRate.median * 100).toFixed(2)}%`
    : '-';
  return (
    `${median(spreads.throughput, 0)} ${unit}, p50 ${milliseconds(spreads.p50.median)} ms, ` +
    `p99 ${milliseconds(spreads.p99.median)} ms, errors ${share}`
  );
}

/** One console line per block: messages per second and the share not applied for the queue. */
function blockLine(block: BlockReport): string {
  const clients = block.concurrency === undefined ? '' : `, ${block.concurrency} clients`;
  const head = `${block.scenario}, ${block.instances} instances${clients}`;
  const failure = block.failure === undefined ? '' : ` (${block.failure})`;
  if (block.repetitions.length === 0) {
    return `${head}: did not run${failure}`;
  }
  const checks = `checks ${blockPassed(block) ? 'passed' : 'FAILED'}${failure}`;
  if (block.scenario === 'queue') {
    const share = Number.isFinite(block.errorRate.median)
      ? `${(block.errorRate.median * 100).toFixed(2)}%`
      : '-';
    return `${head}: ${median(block.throughput, 0)} msg/s, not applied ${share}, ${checks}`;
  }
  if (block.hot !== undefined) {
    return `${head}: cold wallets ${requestsText(block, 'req/s')}; hot wallet ${requestsText(block.hot, 'req/s')}, ${checks}`;
  }
  const unit = block.scenario === 'mixed' ? 'operations/s' : 'req/s';
  return `${head}: ${requestsText(block, unit)}, ${checks}`;
}

/** How many repetitions the instance group running now has started. */
interface GroupProgress {
  repetitionsStarted: number;
}

async function runBlock(
  context: ScenarioContext,
  block: PlannedBlock,
  options: LoadOptions,
  group: GroupProgress,
): Promise<BlockReport> {
  const scenario = SCENARIOS[block.scenario];
  const repetitions: RepetitionReport[] = [];
  let failure: string | undefined;
  for (let repetition = 1; repetition <= options.repetitions; repetition += 1) {
    try {
      // The group's queues are new for its first repetition; before every later one the events
      // queue is recreated, so what earlier repetitions sent to it does not slow this one.
      const recreateMs =
        group.repetitionsStarted === 0
          ? undefined
          : await freshEventsQueue(context.db, context.queues);
      group.repetitionsStarted += 1;
      const report = await scenario.runRepetition(context, block.concurrency, repetition);
      repetitions.push(
        recreateMs === undefined ? report : { ...report, eventsQueueRecreateMs: recreateMs },
      );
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
  console.log(`run ${runId}: database ${db.name}`);

  const baseEnv = integrationEnv();
  const environment = await collectEnvironment(db, {
    logLevel: options.logLevel,
    sqsEndpoint: baseEnv.SQS_ENDPOINT ?? '',
    sqsMaxReceiveCount: MAX_RECEIVE_COUNT,
  });

  const plan = planBlocks(options, (scenario, instances) =>
    SCENARIOS[scenario].planConcurrency(instances),
  );
  const statsAtStart = await readDatabaseStats(db);
  const blocks: BlockReport[] = [];
  const groupChecks: CheckResult[] = [];
  for (const group of options.instanceGroups) {
    const groupBlocks = plan.filter((block) => block.instances === group);
    let queues: TestQueues;
    let instances: LoadInstance[];
    try {
      queues = await createTestQueues({ maxReceiveCount: MAX_RECEIVE_COUNT });
      resources.queues = queues;
      console.log(
        `group of ${group} instances: queues ${queues.names.queue} and the two beside it`,
      );
      instances = await startLoadInstances(
        group,
        integrationEnv({
          NODE_ENV: 'production',
          DATABASE_NAME: db.name,
          ...queues.env,
          SQS_MAX_RECEIVE_COUNT: String(MAX_RECEIVE_COUNT),
          LOG_LEVEL: options.logLevel,
        }),
        logDir,
      );
    } catch (error) {
      const failure = `the queues or the instances of the group did not start: ${describeFailure(error)}`;
      for (const block of groupBlocks) {
        const report = blockReport({ ...block, repetitions: [], failure });
        blocks.push(report);
        console.log(blockLine(report));
      }
      await deleteGroupQueues();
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
    const progress: GroupProgress = { repetitionsStarted: 0 };
    for (const block of groupBlocks) {
      const report = await runBlock(context, block, options, progress);
      blocks.push(report);
      console.log(blockLine(report));
    }
    try {
      await waitForQuiet(db, queues, QUIET_LIMITS);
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
    await deleteGroupQueues();
  }

  // Every instance has exited, so the counters of their sessions are all published.
  const statsAtEnd = await readDatabaseStats(db);
  const checks = [
    ...groupChecks,
    ...(await finalChecks(db, {
      deadlocks: statsAtEnd.deadlocks - statsAtStart.deadlocks,
      reversalsExpected: plan.some((block) => block.scenario === 'mixed'),
    })),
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
