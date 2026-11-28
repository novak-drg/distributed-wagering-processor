import 'reflect-metadata';
import { MikroORM } from '@mikro-orm/postgresql';
import type { AppConfig } from '../../../src/config/env.schema.ts';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { balanceEqualsLedger } from '../../load/support/verify.ts';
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
  /**
   * Checks the section 13 invariant on every wallet of the database (stored balance equal to the
   * sum of its ledger), unless it was created with walletsDivergeOnPurpose; then closes the ORM
   * and drops the database, whatever the check found, and fails with the count and the first ids
   * of the wallets that differ.
   */
  drop(): Promise<void>;
}

export interface CreateTestDatabaseOptions {
  /** Apply every migration after creating the database. Defaults to true. */
  readonly migrate?: boolean;
  /**
   * The file leaves wallets that differ from their ledger, or a schema without the tables of the
   * check, on purpose, so drop() does not check the section 13 invariant. Defaults to false.
   */
  readonly walletsDivergeOnPurpose?: boolean;
}

// CREATE DATABASE needs a connection to some other database; MikroORM uses this one by default.
const MANAGEMENT_DATABASE = 'postgres';

/** The name and the message of a failure, for a message that joins several. */
function summaryOf(failure: unknown): string {
  return failure instanceof Error ? `${failure.name}: ${failure.message}` : String(failure);
}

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

  const dropDatabase = async (): Promise<void> => {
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
    await dropDatabase();
    throw error;
  }

  const database: TestDatabase = {
    name,
    config,
    orm,
    runner: new MikroOrmTransactionRunner(orm),
    sql: <T>(query: string, params: readonly unknown[] = []) =>
      orm.em.fork().execute<T[]>(query, [...params]),
    drop: async () => {
      const failures: unknown[] = [];
      if (!(options.walletsDivergeOnPurpose ?? false)) {
        try {
          const check = await balanceEqualsLedger(database, 'all');
          if (!check.passed) {
            failures.push(
              new Error(`wallet balance differs from its ledger (section 13): ${check.detail}`),
            );
          }
        } catch (error) {
          failures.push(error);
        }
      }
      try {
        await dropDatabase();
      } catch (error) {
        failures.push(error);
      }
      // A failed drop does not hide what the check found, nor the other way round: the message
      // itself carries both, since a runner may print only the message of an AggregateError.
      if (failures.length > 1) {
        throw new AggregateError(
          failures,
          `the ledger check and the drop of the database failed: ${failures.map(summaryOf).join(' | ')}`,
        );
      }
      if (failures.length === 1) {
        throw failures[0];
      }
    },
  };
  return database;
}
