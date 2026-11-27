import { fileURLToPath } from 'node:url';
import { Migrator } from '@mikro-orm/migrations';
import { defineConfig, PostgreSqlDriver } from '@mikro-orm/postgresql';
import type { AppConfig } from '../config/env.schema.ts';
import { InboxMessageRecord } from '../messaging/infrastructure/persistence/inbox-message.record.ts';
import { OutboxMessageRecord } from '../messaging/infrastructure/persistence/outbox-message.record.ts';
import { WagerTransactionRecord } from '../wagering/infrastructure/persistence/wager-transaction.record.ts';
import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';
import { WalletLedgerEntryRecord } from '../wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';

// Absolute so the runner finds the folder regardless of the process working directory.
const MIGRATIONS_PATH = fileURLToPath(new URL('../../migrations', import.meta.url));

/**
 * Connections per instance. Three instances hold 60 at most, below PostgreSQL's default
 * max_connections of 100.
 */
export const POOL_MAX_CONNECTIONS = 20;

/**
 * How long a caller waits for a free pooled connection, and a new connection for its handshake.
 * Inside TransactionRunner.run the first runs out as POOL_EXHAUSTED, the second as CONNECTION.
 */
export const POOL_ACQUIRE_TIMEOUT_MS = 5_000;

export function buildMikroOrmOptions(config: AppConfig) {
  return defineConfig({
    driver: PostgreSqlDriver,
    host: config.database.host,
    port: config.database.port,
    dbName: config.database.name,
    user: config.database.user,
    password: config.database.password,
    // A wrong DATABASE_NAME must fail, not silently create an empty database on connect.
    ensureDatabase: false,
    pool: { max: POOL_MAX_CONNECTIONS },
    // Merged into the options of the `pg` Pool; MikroORM's own pool settings have no wait timeout.
    driverOptions: { connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS },
    entities: [
      WalletRecord,
      WalletLedgerEntryRecord,
      WagerTransactionRecord,
      InboxMessageRecord,
      OutboxMessageRecord,
    ],
    extensions: [Migrator],
    migrations: {
      tableName: 'schema_migrations',
      path: MIGRATIONS_PATH,
      glob: '!(*.d).{js,ts,cjs}',
      silent: true,
      transactional: true,
      allOrNothing: true,
      // Migrations are hand-written SQL: no schema diffing, no snapshot file.
      snapshot: false,
      snapshotOnMigrate: false,
    },
  });
}
