import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import path from 'node:path';
import { integrationEnv } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveText, recordLogLine } from '../support/log-hygiene.ts';
import { pollUntil } from '../support/poll.ts';
import { createWorld, type World } from '../workers/support.ts';

// The real entry point in a child process: a start that fails ends with exit code 1 and a single
// JSON line on stderr, by name and code only, with no value of the environment in it.

setDefaultTimeout(60_000);

const PROJECT_ROOT = path.resolve(import.meta.dir, '../../..');
/** Relative to PROJECT_ROOT. */
const ENTRY = 'src/main.ts';
/** Relative to PROJECT_ROOT: makes the ORM provider's factory fail inside the real entry point. */
const ORM_INIT_FAILURE_PRELOAD = 'test/integration/observability/orm-init-failure.preload.ts';
/** Past it the child is killed, so a start that does not fail cannot outlive the test. */
const EXIT_TIMEOUT_MS = 30_000;
/** Sent as PGAPPNAME, so the child's database sessions can be told apart from the test's own. */
const APPLICATION_NAME = 'startup-failure';

interface Run {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Runs the entry point with exactly `env` and waits for it to exit, with `preload` loaded first when
 * given. Bun would otherwise fill the variables missing from `env` with those of a .env file in the
 * working directory.
 */
async function runMain(env: Record<string, string>, preload?: string): Promise<Run> {
  const preloadArgs = preload === undefined ? [] : ['--preload', `./${preload}`];
  const child = Bun.spawn([process.execPath, '--no-env-file', 'run', ...preloadArgs, ENTRY], {
    cwd: PROJECT_ROOT,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const deadline = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
  try {
    // Both pipes are read to the end: a full pipe would block the child.
    const [exitCode, stderr, stdout] = await Promise.all([
      child.exited,
      new Response(child.stderr).text(),
      new Response(child.stdout).text(),
    ]);
    for (const line of [...stderr.split('\n'), ...stdout.split('\n')]) {
      recordLogLine(APPLICATION_NAME, line);
    }
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(deadline);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await child.exited;
    }
  }
}

/** The only line of `stderr`, parsed; fails unless stderr is exactly one line. */
function onlyLine(stderr: string): Record<string, unknown> {
  expect(stderr.endsWith('\n')).toBe(true);
  const lines = stderr.slice(0, -1).split('\n');
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0] ?? '') as Record<string, unknown>;
}

describe('a start with a required variable missing', () => {
  it('exits with 1 and one fatal line that names the variable and holds no value', async () => {
    const { DATABASE_PASSWORD: _missing, ...env } = integrationEnv();

    const { exitCode, stderr } = await runMain(env);

    expect(exitCode).toBe(1);
    const line = onlyLine(stderr);
    expect(line).toEqual({
      level: 'fatal',
      time: expect.any(String),
      msg: 'application failed to start',
      errorName: 'ConfigError',
      problems: ['DATABASE_PASSWORD: is required'],
    });
    expect(new Date(String(line.time)).toISOString()).toBe(String(line.time));
    // The time is the only part of the line that is not a name or a reason.
    const withoutTime = stderr.replace(String(line.time), '');
    for (const value of Object.values(env)) {
      expect(withoutTime).not.toContain(value);
    }
  });
});

describe('a start on a port already taken', () => {
  let world: World;

  beforeAll(async () => {
    world = await createWorld();
  });

  afterAll(async () => {
    try {
      // The child has exited; its sessions leave the database within moments.
      await pollUntil(
        'no database session of the child left',
        async () => {
          const [row] = await world.db.sql<{ sessions: number }>(
            `SELECT count(*)::integer AS sessions FROM pg_stat_activity
              WHERE datname = current_database() AND application_name = ?`,
            [APPLICATION_NAME],
          );
          return row?.sessions === 0 ? true : undefined;
        },
        { timeoutMs: 10_000, intervalMs: 10 },
      );
    } finally {
      await world?.close();
    }
  });

  it('exits with 1 and one fatal line with the code EADDRINUSE', async () => {
    // The application listens on 0.0.0.0, so the port is taken on that same address.
    const taken = Bun.listen({ hostname: '0.0.0.0', port: 0, socket: { data() {} } });
    let run: Run;
    try {
      run = await runMain(
        integrationEnv({
          DATABASE_NAME: world.db.name,
          ...world.queues.env,
          PORT: String(taken.port),
          PGAPPNAME: APPLICATION_NAME,
        }),
      );
    } finally {
      taken.stop(true);
    }

    expect(run.exitCode).toBe(1);
    expect(onlyLine(run.stderr)).toEqual({
      level: 'fatal',
      time: expect.any(String),
      msg: 'application failed to start',
      errorName: 'Error',
      code: 'EADDRINUSE',
    });
  });
});

describe('a start whose provider fails to build', () => {
  it('exits with 1 and one fatal line, and logs the error without its message on the way', async () => {
    // As a connection string in an error message would carry it.
    const secret = `secret-${newId()}`;
    markSensitiveText(secret);

    const { exitCode, stdout, stderr } = await runMain(
      // At debug, every line the application writes on the way out is there to check.
      integrationEnv({ LOG_LEVEL: 'debug', ORM_INIT_FAILURE: `postgres://user:${secret}@host/db` }),
      ORM_INIT_FAILURE_PRELOAD,
    );

    expect(exitCode).toBe(1);
    const fatal = onlyLine(stderr);
    expect(fatal).toEqual({
      level: 'fatal',
      time: expect.any(String),
      msg: 'application failed to start',
      errorName: 'Error',
    });
    // Nest reports the failure through the application logger before it reaches the fatal line.
    const lines = stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.level === 'error')).toEqual([
      expect.objectContaining({
        context: 'ExceptionHandler',
        errorName: 'Error',
        msg: 'framework reported an error',
      }),
    ]);
    for (const line of [...lines, fatal]) {
      for (const field of ['err', 'message', 'detail', 'cause']) {
        expect(Object.keys(line)).not.toContain(field);
      }
    }
    expect(stdout).not.toContain(secret);
    expect(stderr).not.toContain(secret);
  });
});
