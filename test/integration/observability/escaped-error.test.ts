import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import path from 'node:path';
import { integrationEnv } from '../support/env.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveText, recordLogLine } from '../support/log-hygiene.ts';

// The real entry point in a child process: a rejection nothing handles ends it with exit code 1
// after one fatal line on stdout, by name only, with the message of the error nowhere in the output.

setDefaultTimeout(60_000);

const PROJECT_ROOT = path.resolve(import.meta.dir, '../../..');
/** Relative to PROJECT_ROOT. */
const ENTRY = 'src/main.ts';
/** Relative to PROJECT_ROOT: leaves a rejected promise that nothing handles inside the entry point. */
const ESCAPED_REJECTION_PRELOAD = 'test/integration/observability/escaped-rejection.preload.ts';
/** Past it the child is killed, so a process that does not end cannot outlive the test. */
const EXIT_TIMEOUT_MS = 30_000;

describe('a promise rejected with nothing to handle it', () => {
  it('exits with 1 after one fatal line that carries no message', async () => {
    // As the text of a driver error would carry a value.
    const secret = `secret-${newId()}`;
    markSensitiveText(secret);

    const child = Bun.spawn(
      [
        process.execPath,
        '--no-env-file',
        'run',
        '--preload',
        `./${ESCAPED_REJECTION_PRELOAD}`,
        ENTRY,
      ],
      {
        cwd: PROJECT_ROOT,
        env: integrationEnv({
          LOG_LEVEL: 'debug',
          ESCAPED_REJECTION: `insert into wallets values ('${secret}')`,
        }),
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const deadline = setTimeout(() => child.kill('SIGKILL'), EXIT_TIMEOUT_MS);
    let output: { exitCode: number; stdout: string; stderr: string };
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      output = { exitCode, stdout, stderr };
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null) {
        child.kill('SIGKILL');
        await child.exited;
      }
    }
    for (const line of [...output.stdout.split('\n'), ...output.stderr.split('\n')]) {
      recordLogLine('escaped-error', line);
    }

    expect(output.exitCode).toBe(1);
    const lines = output.stdout
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const fatal = lines.filter((line) => line.level === 'fatal');
    expect(fatal).toEqual([
      expect.objectContaining({
        msg: 'unhandled error, exiting',
        origin: 'unhandledRejection',
        errorName: 'Error',
      }),
    ]);
    for (const field of ['err', 'message', 'detail', 'cause']) {
      expect(Object.keys(fatal[0] ?? {})).not.toContain(field);
    }
    expect(output.stdout).not.toContain(secret);
    expect(output.stderr).not.toContain(secret);
  });
});
