import { MikroORM } from '@mikro-orm/postgresql';
import { loadConfig } from '../config/env.schema.ts';
import { createLogger } from '../observability/logging/logger.ts';
import { buildMikroOrmOptions } from './mikro-orm.config.ts';

const COMMANDS = ['up', 'down', 'status'] as const;
type Command = (typeof COMMANDS)[number];

function parseCommand(arg: string | undefined): Command {
  const command = COMMANDS.find((candidate) => candidate === arg);
  if (!command) {
    throw new Error(`Usage: migrate.ts <${COMMANDS.join('|')}>`);
  }
  return command;
}

async function main(): Promise<void> {
  let orm: MikroORM | undefined;
  try {
    const command = parseCommand(process.argv[2]);
    const config = loadConfig(process.env);
    const logger = createLogger(config);
    orm = await MikroORM.init(buildMikroOrmOptions(config));
    const migrator = orm.migrator;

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
    // ConfigError messages list variable names only, so they are safe to print.
    console.error(`migration failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  } finally {
    await orm?.close();
  }
}

if (import.meta.main) {
  await main();
}
