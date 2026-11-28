import { fileURLToPath } from 'node:url';
import { Migrator } from '@mikro-orm/migrations';
import { defineConfig, PostgreSqlDriver } from '@mikro-orm/postgresql';
import { type AppConfig, DEFAULT_DATABASE_POOL_MAX } from '../config/env.schema.ts';
import { InboxMessageRecord } from '../messaging/infrastructure/persistence/inbox-message.record.ts';
import { OutboxMessageRecord } from '../messaging/infrastructure/persistence/outbox-message.record.ts';
import { WagerTransactionRecord } from '../wagering/infrastructure/persistence/wager-transaction.record.ts';
import { SystemLedgerEntryRecord } from '../wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import { WalletRecord } from '../wallet/infrastructure/persistence/wallet.record.ts';
import { WalletLedgerEntryRecord } from '../wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { traceConnection } from './query-tracing.ts';
import { TimeoutClosingClient } from './timeout-closing-client.ts';

// Absolute so the runner finds the folder regardless of the process working directory.
const MIGRATIONS_PATH = fileURLToPath(new URL('../../migrations', import.meta.url));

/** Connections per instance unless DATABASE_POOL_MAX sets another number. */
export const POOL_MAX_CONNECTIONS = DEFAULT_DATABASE_POOL_MAX;

/**
 * How long a caller waits for a free pooled connection, and a new connection for its handshake.
 * Inside TransactionRunner.run the first runs out as POOL_EXHAUSTED, the second as CONNECTION.
 */
export const POOL_ACQUIRE_TIMEOUT_MS = 5_000;

/**
 * How long `pg` waits for the answer to one query before it fails it with "Query read timeout",
 * so a server or network that goes silent without closing the connection cannot hang a caller.
 * Above the statement timeout of a transaction (15 s), so a slow statement still fails on the
 * server as STATEMENT_TIMEOUT first. TimeoutClosingClient then closes that connection: the
 * ROLLBACK of a transaction caught by it fails at once, and the pool opens a new connection.
 */
export const QUERY_TIMEOUT_MS = 20_000;

/** Idle time before TCP keepalive probes a pooled connection the network may have dropped. */
export const KEEPALIVE_INITIAL_DELAY_MS = 10_000;

export interface MikroOrmOptionsOverrides {
  /** Replaces QUERY_TIMEOUT_MS, for tests that wait for it. */
  readonly queryTimeoutMs?: number;
}

export function buildMikroOrmOptions(config: AppConfig, overrides: MikroOrmOptionsOverrides = {}) {
  return defineConfig({
    driver: PostgreSqlDriver,
    host: config.database.host,
    port: config.database.port,
    dbName: config.database.name,
    user: config.database.user,
    password: config.database.password,
    // A wrong DATABASE_NAME must fail, not silently create an empty database on connect.
    ensureDatabase: false,
    pool: { max: config.databasePool.maxConnections },
    // Merged into the options of the `pg` Pool (pg 8.23: lib/connection-parameters.js and
    // lib/client.js read these names; pg-pool 3.14 builds its connections with `Client`);
    // MikroORM's own pool settings have no wait timeout.
    driverOptions: {
      Client: TimeoutClosingClient,
      connectionTimeoutMillis: POOL_ACQUIRE_TIMEOUT_MS,
      query_timeout: overrides.queryTimeoutMs ?? QUERY_TIMEOUT_MS,
      keepAlive: true,
      keepAliveInitialDelayMillis: KEEPALIVE_INITIAL_DELAY_MS,
    },
    // A span per statement, inside a trace; without tracing the connections are left as they are.
    ...(config.tracing.enabled ? { onCreateConnection: traceConnection } : {}),
    entities: [
      WalletRecord,
      WalletLedgerEntryRecord,
      SystemLedgerEntryRecord,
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
