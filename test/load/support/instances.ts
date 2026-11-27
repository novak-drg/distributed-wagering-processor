import { closeSync, openSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Subprocess } from 'bun';
import { findClosedPort } from '../../integration/support/app-factory.ts';
import { pollUntil } from '../../integration/support/poll.ts';

// Application processes for the load: the test entry of the process tests (the real src/main.ts
// plus an end when this process goes away), with stdout and stderr written straight to a file.
// The file is read only while an instance starts, never while the load runs.

export interface LoadInstance {
  readonly name: string;
  readonly pid: number;
  readonly baseUrl: string;
  /** Where its stdout and stderr go; never read while the load runs. */
  readonly logFile: string;
  /** False once the process has exited. */
  readonly running: boolean;
  /** SIGKILL; resolves once the process has exited. */
  kill(): Promise<void>;
}

/** The repository root, found from this file. */
export const PROJECT_ROOT = path.resolve(import.meta.dir, '../../..');
/** Relative to PROJECT_ROOT. */
const ENTRY = 'test/processes/support/instance-main.ts';
const START_ATTEMPTS = 3;
const READY_TIMEOUT_MS = 15_000;
const READY_INTERVAL_MS = 25;
/** One readiness request; the readiness checks of the application take at most 2 s. */
const READY_REQUEST_TIMEOUT_MS = 5_000;
/** The end of a log file quoted when an instance fails to start. */
const LOG_TAIL_CHARS = 2_000;

/** Instances whose process has not exited yet. */
const liveInstances = new Set<SpawnedLoadInstance>();
/** Names of every instance started by this process, for the database sessions they leave. */
const startedNames = new Set<string>();
/** Numbers the instances of this process, so names and log files never repeat across groups. */
let instanceCount = 0;

// The generator ending by an exception: no child is left behind. Only synchronous work runs here.
process.on('exit', () => {
  for (const instance of liveInstances) {
    instance.subprocess.kill('SIGKILL');
  }
});

class SpawnedLoadInstance implements LoadInstance {
  readonly exited: Promise<number>;

  constructor(
    readonly name: string,
    readonly baseUrl: string,
    readonly logFile: string,
    readonly subprocess: Subprocess<'pipe', number, number>,
    logFd: number,
  ) {
    this.exited = subprocess.exited.finally(() => {
      liveInstances.delete(this);
      closeSync(logFd);
    });
  }

  get pid(): number {
    return this.subprocess.pid;
  }

  get running(): boolean {
    return this.subprocess.exitCode === null && this.subprocess.signalCode === null;
  }

  async kill(): Promise<void> {
    if (this.running) {
      this.subprocess.kill('SIGKILL');
    }
    await this.exited;
  }
}

function spawnInstance(
  name: string,
  env: Readonly<Record<string, string>>,
  port: number,
  logFile: string,
): SpawnedLoadInstance {
  // One descriptor for both streams, so their lines interleave in the order written.
  const logFd = openSync(logFile, 'w');
  let subprocess: Subprocess<'pipe', number, number>;
  try {
    subprocess = Bun.spawn([process.execPath, 'run', ENTRY], {
      cwd: PROJECT_ROOT,
      env: { ...env, PORT: String(port), PGAPPNAME: name },
      // A pipe this process never writes to: the instance ends itself when the generator is gone.
      stdin: 'pipe',
      stdout: logFd,
      stderr: logFd,
    });
  } catch (error) {
    closeSync(logFd);
    throw error;
  }
  const instance = new SpawnedLoadInstance(
    name,
    `http://127.0.0.1:${port}`,
    logFile,
    subprocess,
    logFd,
  );
  liveInstances.add(instance);
  startedNames.add(name);
  return instance;
}

function logText(logFile: string): string {
  try {
    return readFileSync(logFile, 'utf8');
  } catch {
    return '';
  }
}

/** Whether this instance wrote that it listens on `port` (written at LOG_LEVEL info and below). */
function loggedListening(logFile: string, port: number): boolean {
  for (const line of logText(logFile).split('\n')) {
    if (!line.includes('application listening')) {
      continue;
    }
    try {
      const record = JSON.parse(line) as { msg?: unknown; port?: unknown };
      if (record.msg === 'application listening' && record.port === port) {
        return true;
      }
    } catch {
      // Not a JSON line.
    }
  }
  return false;
}

async function answersReady(baseUrl: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/health/ready`, {
      signal: AbortSignal.timeout(READY_REQUEST_TIMEOUT_MS),
    });
    await response.arrayBuffer();
    return response.status === 200;
  } catch {
    return false;
  }
}

/**
 * READY once the port answers readiness 200 while this process runs; EXITED if it ended first.
 * When the instance logs at info, its own "application listening" line on `port` is required
 * too, so another process holding the same port is never taken for it. At warn that line is not
 * written and only the running process and the answer are checked.
 */
async function readiness(
  instance: SpawnedLoadInstance,
  port: number,
  needsListeningLine: boolean,
): Promise<'READY' | 'EXITED'> {
  try {
    return await pollUntil(
      `${instance.name} ready on port ${port}`,
      async () => {
        if (!instance.running) {
          return 'EXITED';
        }
        if (needsListeningLine && !loggedListening(instance.logFile, port)) {
          return undefined;
        }
        return (await answersReady(instance.baseUrl)) && instance.running ? 'READY' : undefined;
      },
      { timeoutMs: READY_TIMEOUT_MS, intervalMs: READY_INTERVAL_MS },
    );
  } catch (error) {
    await instance.kill();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; log: ${logText(instance.logFile).slice(-LOG_TAIL_CHARS)}`,
    );
  }
}

/** Starts one instance, trying another port when it exits before it is ready (port taken). */
async function startOne(
  name: string,
  env: Readonly<Record<string, string>>,
  logDir: string,
): Promise<SpawnedLoadInstance> {
  const logFile = path.join(logDir, `${name}.log`);
  const needsListeningLine = env.LOG_LEVEL !== 'warn';
  const failures: string[] = [];
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
    const port = await findClosedPort();
    const instance = spawnInstance(name, env, port, logFile);
    if ((await readiness(instance, port, needsListeningLine)) === 'READY') {
      return instance;
    }
    const code = await instance.exited;
    failures.push(
      `port ${port}: exited with ${code} before it was ready; log: ${logText(logFile).slice(-LOG_TAIL_CHARS)}`,
    );
  }
  throw new Error(`${name} did not start in ${START_ATTEMPTS} attempts:\n${failures.join('\n')}`);
}

/**
 * Starts `count` instances through test/processes/support/instance-main.ts with `env` plus each one's
 * PORT and PGAPPNAME, and resolves when all of them answer GET /health/ready with 200 (15 s each,
 * up to 3 port attempts, like the process tests). Names are load-instance-<n>, numbered across the
 * whole run; each one's stdout and stderr go to <logDir>/<name>.log. If one fails, the others are
 * killed and the error is thrown.
 */
export async function startLoadInstances(
  count: number,
  env: Readonly<Record<string, string>>,
  logDir: string,
): Promise<LoadInstance[]> {
  const names = Array.from({ length: count }, () => {
    instanceCount += 1;
    return `load-instance-${instanceCount}`;
  });
  const results = await Promise.allSettled(names.map((name) => startOne(name, env, logDir)));
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    await Promise.all(
      results.map((result) => (result.status === 'fulfilled' ? result.value.kill() : undefined)),
    );
    throw failure.reason;
  }
  return results.map((result) => (result as PromiseFulfilledResult<SpawnedLoadInstance>).value);
}

/** Kills every instance still running and waits for them to exit. Safe to call more than once. */
export async function killAllLoadInstances(): Promise<void> {
  await Promise.all([...liveInstances].map((instance) => instance.kill()));
}

/** Names of every instance started so far by this process, the dead ones included. */
export function startedInstanceNames(): readonly string[] {
  return [...startedNames];
}
