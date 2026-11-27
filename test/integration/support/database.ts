import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { integrationConfig } from './env.ts';

export interface TestDatabase {
  readonly name: string;
  /** integrationConfig pointing at this database. */
  readonly config: AppConfig;
  readonly orm: MikroORM;
  readonly runner: MikroOrmTransactionRunner;
  /**
   * Raw SQL in auto-commit, outside any runner transaction. Placeholders are `?` (MikroORM inlines
   * the values). Errors arrive as MikroORM DriverExceptions; timestamptz columns come back as
   * strings because MikroORM leaves them unparsed for raw queries.
   */
  sql<T = Record<string, unknown>>(query: string, params?: readonly unknown[]): Promise<T[]>;
  /** Closes the ORM and drops the database. */
  drop(): Promise<void>;
}

export interface CreateTestDatabaseOptions {
  /** Apply every migration after creating the database. Defaults to true. */
  readonly migrate?: boolean;
}

// CREATE DATABASE needs a connection to some other database; MikroORM uses this one by default.
const MANAGEMENT_DATABASE = 'postgres';

/**
 * CREATE DATABASE with a unique name, then every migration up. Ledger, transactions and wallets
 * refuse DELETE and TRUNCATE, so each test file gets its own database instead of cleaning one.
 * Anything else connected to the database (a Nest app, another ORM) must be closed before drop().
 */
export async function createTestDatabase(
  options: CreateTestDatabaseOptions = {},
): Promise<TestDatabase> {
  const name = `wagering_test_${Bun.randomUUIDv7().replaceAll('-', '')}`;
  const config = integrationConfig({ DATABASE_NAME: name });
  const orm = await MikroORM.init({
    ...buildMikroOrmOptions(config),
    dbName: MANAGEMENT_DATABASE,
  });
  // Runs CREATE DATABASE on the management database, then reconnects the ORM to the new one.
  await orm.schema.createDatabase(name);

  const drop = async (): Promise<void> => {
    try {
      await orm.schema.dropDatabase(name);
    } finally {
      await orm.close(true);
    }
  };

  try {
    if (options.migrate ?? true) {
      await orm.migrator.up();
    }
  } catch (error) {
    await drop();
    throw error;
  }

  return {
    name,
    config,
    orm,
    runner: new MikroOrmTransactionRunner(orm),
    sql: <T>(query: string, params: readonly unknown[] = []) =>
      orm.em.fork().execute<T[]>(query, [...params]),
    drop,
  };
}
