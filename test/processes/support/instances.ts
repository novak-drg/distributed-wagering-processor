import path from 'node:path';
import type { Subprocess } from 'bun';
import { findClosedPort, type LogRecord } from '../../integration/support/app-factory.ts';
import { integrationEnv } from '../../integration/support/env.ts';
import { noteLogProducer, recordLogLine } from '../../integration/support/log-hygiene.ts';
import { pollUntil } from '../../integration/support/poll.ts';

// Real application processes for the tests: spawned through instance-main.ts, observed through
// their stdout (one JSON log line each) and stopped by a signal.

/**
 * False on Windows, where Bun's kill('SIGTERM') ends a child at once without running any handler
 * (measured: exit 143, no shutdown hook). On Linux the signal reaches the child's handlers.
 */
export const SIGNALS_ARE_DELIVERED = process.platform !== 'win32';

export interface InstanceOptions {
  /** Shown in failures and sent as PGAPPNAME, so the instance's database sessions carry it. */
  readonly name: string;
  /** Variables on top of integrationEnv: database, queue names, SQS endpoint. */
  readonly env: Readonly<Record<string, string>>;
}

/** One application process started through instance-main.ts. */
export interface Instance {
  readonly name: string;
  readonly pid: number;
  readonly baseUrl: string;
  /** Every JSON line written to stdout so far, in order. */
  readonly logs: readonly LogRecord[];
  /** Lines of stdout that were not JSON. */
  readonly rawStdout: readonly string[];
  /**
   * The exit code (137 after SIGKILL; after SIGTERM 0 on Linux, once the shutdown hooks ran, and
   * 143 on Windows), once stdout and stderr are read.
   */
  readonly exited: Promise<number>;
  /** False once the process has exited. */
  readonly running: boolean;
  /** The process itself, for a signal the harness does not send (kill('SIGTERM') on Windows). */
  readonly subprocess: Subprocess<'pipe', 'pipe', 'pipe'>;
  stderr(): string;
  withMessage(message: string): LogRecord[];
  /** Polls the logs until a record satisfies the predicate; fails at once if stdout has ended. */
  waitForLog(
    description: string,
    predicate: (record: LogRecord) => boolean,
    timeoutMs?: number,
  ): Promise<LogRecord>;
  /** SIGKILL, on every platform; resolves once the process has exited. */
  kill(): Promise<void>;
  /** SIGTERM where signals are delivered; throws on Windows. Resolves with the exit code. */
  terminate(): Promise<number>;
}

/** The repository root, found from this file so that any copy of the project runs the same way. */
const PROJECT_ROOT = path.resolve(import.meta.dir, '../../..');
/** Relative to PROJECT_ROOT. */
const ENTRY = 'test/processes/support/instance-main.ts';
const START_ATTEMPTS = 3;
const READY_TIMEOUT_MS = 15_000;
const READY_INTERVAL_MS = 25;
/** One readiness request; the readiness checks of the application take at most 2 s. */
const READY_REQUEST_TIMEOUT_MS = 5_000;
const LOG_TIMEOUT_MS = 15_000;
const LOG_INTERVAL_MS = 25;

type Child = Subprocess<'pipe', 'pipe', 'pipe'>;

/** Instances whose process has not exited yet. */
const liveInstances = new Set<SpawnedInstance>();

// The runner ending by an exception outside a test: no child is left behind. Only synchronous
// work runs in an exit handler.
process.on('exit', () => {
  for (const instance of liveInstances) {
    instance.subprocess.kill('SIGKILL');
  }
});

/** Calls `onLine` with every line of `stream`, without its line break, in order. */
async function readLines(
  stream: ReadableStream<Uint8Array>,
  onLine: (line: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    let end = pending.indexOf('\n');
    while (end >= 0) {
      const line = pending.slice(0, end).replace(/\r$/, '');
      pending = pending.slice(end + 1);
      if (line !== '') {
        onLine(line);
      }
      end = pending.indexOf('\n');
    }
  }
  pending += decoder.decode();
  if (pending !== '') {
    onLine(pending);
  }
}

async function readText(
  stream: ReadableStream<Uint8Array>,
  onText: (text: string) => void,
): Promise<void> {
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    onText(decoder.decode(chunk, { stream: true }));
  }
  onText(decoder.decode());
}

/** Splits text that arrives in pieces into complete lines. */
class LineSplitter {
  private pending = '';

  push(text: string): string[] {
    const lines = (this.pending + text).split('\n');
    this.pending = lines.pop() ?? '';
    return lines.map(withoutCarriageReturn).filter((line) => line !== '');
  }

  flush(): string[] {
    const last = withoutCarriageReturn(this.pending);
    this.pending = '';
    return last === '' ? [] : [last];
  }
}

const withoutCarriageReturn = (line: string): string => line.replace(/\r$/, '');

/** The JSON object of a log line, or undefined when the line is anything else. */
function logRecordOf(line: string): LogRecord | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as LogRecord)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Every stdout line of every instance passes here, once, in the order written. */
function recordLine(instance: SpawnedInstance, line: string): void {
  recordLogLine(instance.name, line);
  const record = logRecordOf(line);
  if (record === undefined) {
    instance.rawStdout.push(line);
  } else {
    instance.logs.push(record);
  }
}

class SpawnedInstance implements Instance {
  readonly logs: LogRecord[] = [];
  readonly rawStdout: string[] = [];
  readonly exited: Promise<number>;
  private stderrText = '';
  private outputEnded = false;

  constructor(
    readonly name: string,
    readonly baseUrl: string,
    readonly subprocess: Child,
  ) {
    const stdoutRead = readLines(subprocess.stdout, (line) => recordLine(this, line)).finally(
      () => {
        this.outputEnded = true;
      },
    );
    // Whatever the process writes to stderr is a log line too, for the sweep.
    const stderrLines = new LineSplitter();
    const recordStderr = (lines: string[]): void => {
      for (const line of lines) {
        recordLogLine(`${name} stderr`, line);
      }
    };
    const stderrRead = readText(subprocess.stderr, (text) => {
      this.stderrText += text;
      recordStderr(stderrLines.push(text));
    }).finally(() => recordStderr(stderrLines.flush()));
    this.exited = Promise.all([subprocess.exited, stdoutRead, stderrRead]).then(([code]) => code);
  }

  get pid(): number {
    return this.subprocess.pid;
  }

  get running(): boolean {
    return this.subprocess.exitCode === null && this.subprocess.signalCode === null;
  }

  stderr(): string {
    return this.stderrText;
  }

  withMessage(message: string): LogRecord[] {
    return this.logs.filter((record) => record.msg === message);
  }

  waitForLog(
    description: string,
    predicate: (record: LogRecord) => boolean,
    timeoutMs = LOG_TIMEOUT_MS,
  ): Promise<LogRecord> {
    return pollUntil(
      `${this.name}: ${description}`,
      async () => {
        const found = this.logs.find(predicate);
        if (found === undefined && this.outputEnded) {
          throw new Error(`${this.name} exited without logging: ${description}`);
        }
        return found;
      },
      { timeoutMs, intervalMs: LOG_INTERVAL_MS },
    );
  }

  async kill(): Promise<void> {
    if (this.running) {
      this.subprocess.kill('SIGKILL');
    }
    await this.exited;
  }

  terminate(): Promise<number> {
    if (!SIGNALS_ARE_DELIVERED) {
      throw new Error(
        'terminate() needs delivered signals: on Windows kill("SIGTERM") ends the process at once',
      );
    }
    this.subprocess.kill('SIGTERM');
    return this.exited;
  }
}

function spawnInstance(options: InstanceOptions, port: number): SpawnedInstance {
  noteLogProducer();
  const subprocess = Bun.spawn([process.execPath, 'run', ENTRY], {
    cwd: PROJECT_ROOT,
    // Nothing of the runner's own environment: a developer's .env or the CI job's variables do
    // not change what the instance uses.
    env: integrationEnv({
      ...options.env,
      PORT: String(port),
      LOG_LEVEL: 'debug',
      PGAPPNAME: options.name,
    }),
    // A pipe the runner never writes to: the instance ends itself when the runner goes away.
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const instance = new SpawnedInstance(options.name, `http://127.0.0.1:${port}`, subprocess);
  liveInstances.add(instance);
  void subprocess.exited.then(() => liveInstances.delete(instance));
  return instance;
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
 * READY once this process logged that it listens on `port` and the port answers readiness 200, so
 * another process on the same port is never taken for it; EXITED if it ended first.
 */
async function readiness(instance: SpawnedInstance, port: number): Promise<'READY' | 'EXITED'> {
  try {
    return await pollUntil(
      `${instance.name} ready on port ${port}`,
      async () => {
        if (!instance.running) {
          return 'EXITED';
        }
        const listening = instance.logs.some(
          (record) => record.msg === 'application listening' && record.port === port,
        );
        return listening && (await answersReady(instance.baseUrl)) ? 'READY' : undefined;
      },
      { timeoutMs: READY_TIMEOUT_MS, intervalMs: READY_INTERVAL_MS },
    );
  } catch (error) {
    await instance.kill();
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; stderr: ${instance.stderr()}`,
    );
  }
}

/**
 * Spawns one instance and resolves when GET /health/ready answers 200. An instance that exits
 * before it is ready (its port taken in the meantime) is tried again on another port, up to 3
 * attempts.
 */
export async function startInstance(options: InstanceOptions): Promise<Instance> {
  const failures: string[] = [];
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
    const port = await findClosedPort();
    const instance = spawnInstance(options, port);
    if ((await readiness(instance, port)) === 'READY') {
      return instance;
    }
    const code = await instance.exited;
    failures.push(
      `port ${port}: exited with ${code} before it was ready; stderr: ${instance.stderr()}`,
    );
  }
  throw new Error(
    `${options.name} did not start in ${START_ATTEMPTS} attempts:\n${failures.join('\n')}`,
  );
}

/** Kills every instance still running and waits for them to exit. Safe to call more than once. */
export async function killAllInstances(): Promise<void> {
  await Promise.all([...liveInstances].map((instance) => instance.kill()));
}
