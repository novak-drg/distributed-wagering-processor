import { fileURLToPath } from 'node:url';
import { Migrator } from '@mikro-orm/migrations';
import { defineConfig, PostgreSqlDriver } from '@mikro-orm/postgresql';
import type { AppConfig } from '../config/env.schema.ts';

// Absolute so the runner finds the folder regardless of the process working directory.
const MIGRATIONS_PATH = fileURLToPath(new URL('../../migrations', import.meta.url));

export function buildMikroOrmOptions(config: AppConfig) {
  return defineConfig({
    driver: PostgreSqlDriver,
    host: config.database.host,
    port: config.database.port,
    dbName: config.database.name,
    user: config.database.user,
    password: config.database.password,
    entities: [],
    // No entities exist yet; remove this once the first one is registered.
    discovery: { warnWhenNoEntities: false },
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
