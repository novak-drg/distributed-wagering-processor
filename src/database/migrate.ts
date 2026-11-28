import type { IMigrator } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { loadConfig } from '../config/env.schema.ts';
import { createLogger } from '../observability/logging/logger.ts';
import { startupFailureFields } from '../observability/logging/startup-failure.ts';
import { buildMikroOrmOptions } from './mikro-orm.config.ts';

const COMMANDS = ['up', 'down', 'status'] as const;
type Command = (typeof COMMANDS)[number];

class UsageError extends Error {}

// A schema object name: short and made of the characters of an identifier.
const OBJECT_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

/** `constraint` and `table` of a database error, when each is a name. Never `message` or `detail`. */
function violatedObject(error: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of ['constraint', 'table'] as const) {
    const value = (error as Partial<Record<typeof key, unknown>> | null)?.[key];
    if (typeof value === 'string' && OBJECT_NAME.test(value)) {
      fields[key] = value;
    }
  }
  return fields;
}

/**
 * The line a failed command prints: the problems of an invalid configuration or the usage text,
 * else the name and code of the error, the migration that was running and the constraint and table
 * the database names. Never the message or the detail, which a driver may fill with a query and its
 * values.
 */
export function migrationFailureLine(error: unknown, migration?: string): string {
  const fields =
    error instanceof UsageError
      ? { reason: error.message }
      : {
          ...startupFailureFields(error),
          ...(migration === undefined ? {} : { migration }),
          ...violatedObject(error),
        };
  return JSON.stringify({ level: 'error', msg: 'migration failed', ...fields });
}

/** Follows the migrator: the name of the migration it started last, applying or reverting. */
export function watchRunning(migrator: IMigrator): () => string | undefined {
  let running: string | undefined;
  for (const event of ['migrating', 'reverting'] as const) {
    migrator.on(event, ({ name }) => {
      running = name;
    });
  }
  return () => running;
}

function parseCommand(arg: string | undefined): Command {
  const command = COMMANDS.find((candidate) => candidate === arg);
  if (!command) {
    throw new UsageError(`Usage: migrate.ts <${COMMANDS.join('|')}>`);
  }
  return command;
}

async function main(): Promise<void> {
  let orm: MikroORM | undefined;
  let running: () => string | undefined = () => undefined;
  try {
    const command = parseCommand(process.argv[2]);
    const config = loadConfig(process.env);
    const logger = createLogger(config);
    orm = await MikroORM.init(buildMikroOrmOptions(config));
    const migrator = orm.migrator;
    running = watchRunning(migrator);

    if (command === 'up') {
      const applied = await migrator.up();
      logger.info({ applied: applied.map((m) => m.name) }, 'migrations applied');
    } else if (command === 'down') {
      const reverted = await migrator.down();
      logger.info({ reverted: reverted.map((m) => m.name) }, 'migration reverted');
    } else {
      const executed = await migrator.getExecuted();
      const pending = await migrator.getPending();
      console.log(`executed (${executed.length}):`);
      for (const migration of executed) {
        console.log(`  ${migration.name}`);
      }
      console.log(`pending (${pending.length}):`);
      for (const migration of pending) {
        console.log(`  ${migration.name}`);
      }
    }
  } catch (error) {
    console.error(migrationFailureLine(error, running()));
    process.exitCode = 1;
  } finally {
    await orm?.close();
  }
}

if (import.meta.main) {
  await main();
}
