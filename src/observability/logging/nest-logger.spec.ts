import { describe, expect, it } from 'bun:test';
import {
  type BeforeApplicationShutdown,
  Injectable,
  Logger,
  type LoggerService,
  Module,
  type OnModuleDestroy,
} from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { createLogger } from './logger.ts';
import { FRAMEWORK_ERROR_MESSAGE, NestLogger } from './nest-logger.ts';

const SECRET = 'SECRET-7c41';
const URL_WITH_PASSWORD = `postgres://user:${SECRET}@host/db`;

type Line = Record<string, unknown>;

/** A NestLogger over a real pino logger that keeps every line it writes. */
function capture(): { raw: string[]; lines: () => Line[]; nest: NestLogger } {
  const raw: string[] = [];
  const logger = createLogger(
    { logLevel: 'trace', serviceName: 'nest-logger-spec' },
    {
      write(chunk: string) {
        raw.push(...chunk.split('\n').filter((line) => line !== ''));
      },
    },
  );
  return {
    raw,
    lines: () => raw.map((line) => JSON.parse(line) as Line),
    nest: new NestLogger(logger),
  };
}

/** A line without its time, service, hostname and pid. */
function withoutBase({
  time: _time,
  service: _service,
  hostname: _hostname,
  pid: _pid,
  ...line
}: Line): Line {
  return line;
}

/** Lines were written, and none holds the secret or a field that carries a message. */
function expectNoSecret(raw: readonly string[]): void {
  expect(raw.length).toBeGreaterThan(0);
  for (const line of raw) {
    expect(line).not.toContain(SECRET);
    const keys = Object.keys(JSON.parse(line) as Line);
    for (const field of ['err', 'message', 'detail', 'cause']) {
      expect(keys).not.toContain(field);
    }
  }
}

describe('NestLogger', () => {
  it('writes an Error that Nest reports by name and stack frames only, under a message of its own', () => {
    const { raw, lines, nest } = capture();

    // ExceptionHandler.logger.error(exception), as the Logger of a context passes it.
    nest.error(new Error(URL_WITH_PASSWORD), undefined, 'ExceptionHandler');

    expectNoSecret(raw);
    expect(lines().map(withoutBase)).toEqual([
      {
        level: 'error',
        context: 'ExceptionHandler',
        errorName: 'Error',
        stack: expect.stringMatching(/^ {4}at /),
        msg: FRAMEWORK_ERROR_MESSAGE,
      },
    ]);
  });

  it('never takes a stack passed after the error for its context', () => {
    const { raw, lines, nest } = capture();
    const error = new Error(`player P-${SECRET} amount 999.99`);

    // Logger.error(err, err?.stack), as the shutdown hooks call it.
    nest.error(error, error.stack);

    expectNoSecret(raw);
    const [line] = lines();
    expect(line).not.toHaveProperty('context');
    expect(line).toMatchObject({
      level: 'error',
      errorName: 'Error',
      msg: FRAMEWORK_ERROR_MESSAGE,
    });
  });

  it('drops a stack passed as text, and the text that comes with it', () => {
    const { raw, lines, nest } = capture();
    const error = new Error(URL_WITH_PASSWORD);

    nest.error('Error happened during shutdown', error.stack, 'NestApplicationContext');

    expectNoSecret(raw);
    expect(lines().map(withoutBase)).toEqual([
      {
        level: 'error',
        context: 'NestApplicationContext',
        errorName: 'string',
        msg: FRAMEWORK_ERROR_MESSAGE,
      },
    ]);
  });

  it('drops the text of an error passed as the message', () => {
    const { raw, lines, nest } = capture();

    // The listen failure handler logs e.toString().
    nest.error(new Error(URL_WITH_PASSWORD).toString());
    nest.error(`TypeError: cannot connect to ${URL_WITH_PASSWORD}`);

    expectNoSecret(raw);
    expect(lines().map((line) => line.msg)).toEqual([
      FRAMEWORK_ERROR_MESSAGE,
      FRAMEWORK_ERROR_MESSAGE,
    ]);
  });

  it('drops the message and stack of an object that carries them, at any level', () => {
    const { raw, lines, nest } = capture();

    nest.warn({ message: URL_WITH_PASSWORD }, 'SomeContext');
    nest.fatal({ stack: `Error: ${URL_WITH_PASSWORD}\n    at main (x.ts:1:1)` });
    nest.log(new Error(URL_WITH_PASSWORD), 'MikroORM');

    expectNoSecret(raw);
    expect(lines().map((line) => [line.level, line.msg, line.errorName])).toEqual([
      ['warn', FRAMEWORK_ERROR_MESSAGE, 'object'],
      ['fatal', FRAMEWORK_ERROR_MESSAGE, 'object'],
      ['info', FRAMEWORK_ERROR_MESSAGE, 'Error'],
    ]);
  });

  it('writes the text of a line that does not come from an error, with its context', () => {
    const { lines, nest } = capture();

    nest.log('Nest application successfully started', 'NestApplication');
    nest.log('Mapped {/wallets, POST} route', 'RouterExplorer');
    nest.warn('a plain warning');

    expect(lines().map((line) => [line.level, line.context, line.msg])).toEqual([
      ['info', 'NestApplication', 'Nest application successfully started'],
      ['debug', 'RouterExplorer', 'Mapped {/wallets, POST} route'],
      ['warn', undefined, 'a plain warning'],
    ]);
  });
});

/** A provider whose shutdown hooks fail with sensitive text in the message. */
@Injectable()
class FailingOnShutdown implements OnModuleDestroy, BeforeApplicationShutdown {
  onModuleDestroy(): void {
    throw new Error(`player P-${SECRET} amount 999.99`);
  }

  async beforeApplicationShutdown(): Promise<void> {
    throw new Error(URL_WITH_PASSWORD);
  }
}

@Module({ providers: [FailingOnShutdown] })
class FailingModule {}

describe('NestLogger on the shutdown path', () => {
  it('writes the errors of failing shutdown hooks without their message', async () => {
    // The application context makes the logger Nest's static one: it is put back afterwards.
    const previous = (Logger as unknown as { staticInstanceRef?: LoggerService }).staticInstanceRef;
    const { raw, lines, nest } = capture();
    try {
      const app = await NestFactory.createApplicationContext(FailingModule, { logger: nest });
      await app.close();
    } finally {
      Logger.overrideLogger(previous ?? false);
    }

    const errors = lines().filter((line) => line.level === 'error');
    expect(errors).toHaveLength(2);
    for (const line of errors) {
      expect(line).toMatchObject({ errorName: 'Error', msg: FRAMEWORK_ERROR_MESSAGE });
      expect(line).not.toHaveProperty('context');
    }
    expectNoSecret(raw);
  });
});
