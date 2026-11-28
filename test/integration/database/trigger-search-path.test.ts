import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { EntityManager } from '@mikro-orm/postgresql';
import { MikroORM } from '@mikro-orm/postgresql';
import { Migration20261127101345_pin_trigger_function_search_path } from '../../../migrations/Migration20261127101345_pin_trigger_function_search_path.ts';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from '../../../src/database/mikro-orm-transaction-runner.ts';
import { SystemLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import { expectViolation } from '../double-entry/support.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import {
  counterpartRow,
  insertProcessedTransaction,
  insertRow,
  newId,
  openEmptyWallet,
  openWallet,
  type Sql,
  sqlOf,
  walletBalances,
} from '../support/fixtures.ts';

// A trigger function resolves the tables it reads when it runs, in the session that writes, where
// pg_temp is searched first unless the search path names it. A role with no DDL rights still has
// TEMP on the database (PUBLIC's default), so it could shadow a ledger table with a temporary one
// and commit unbalanced books with every trigger on. Every trigger function pins its search path
// to `public, pg_temp`; the attacks below are refused by the rule each one tried to get around.

const PINNED = ['search_path=public, pg_temp'];

const TRIGGER_FUNCTIONS = [
  'inbox_messages_guard',
  'outbox_messages_guard',
  'system_ledger_entries_append_only',
  'system_ledger_entries_mirror_wallet_entry',
  'wager_transactions_guard',
  'wager_transactions_require_ledger_entry',
  'wallet_ledger_entries_append_only',
  'wallet_ledger_entries_match_sources',
  'wallet_ledger_entries_require_counterpart',
  'wallets_guard',
  'wallets_require_ledger_entry',
];

/** The functions the pinning migration alters; the house ledger ones are created pinned. */
const PINNED_BY_MIGRATION = [
  'wager_transactions_guard',
  'wager_transactions_require_ledger_entry',
  'wallet_ledger_entries_append_only',
  'wallet_ledger_entries_match_sources',
  'wallets_guard',
  'wallets_require_ledger_entry',
];

/** Every function of the public schema with its settings, and whether a user trigger runs it. */
async function functionSettings(
  db: TestDatabase,
): Promise<{ name: string; config: string[] | null; trigger: boolean }[]> {
  return db.sql(
    `SELECT p.proname AS name, p.proconfig AS config,
            EXISTS (SELECT 1 FROM pg_trigger t WHERE t.tgfoid = p.oid AND NOT t.tgisinternal) AS trigger
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
      ORDER BY p.proname`,
  );
}

interface RestrictedRole {
  readonly runner: MikroOrmTransactionRunner;
  /** Runs `work` in one transaction of the role, with raw SQL and the EntityManager. */
  run(work: (sql: Sql, em: EntityManager) => Promise<void>): Promise<void>;
}

/**
 * A login role created for one test and dropped after it, also when it fails: NOSUPERUSER, no
 * CREATEDB or CREATEROLE, SELECT, INSERT and UPDATE on the tables, and the TEMP privilege PUBLIC
 * has on every new database. Name and password are random hex, so they are safe to inline.
 */
async function withRestrictedRole(
  db: TestDatabase,
  work: (role: RestrictedRole) => Promise<void>,
): Promise<void> {
  const name = `search_path_test_${newId().replaceAll('-', '').slice(-16)}`;
  const password = newId().replaceAll('-', '');
  let orm: MikroORM | undefined;
  await db.sql(
    `CREATE ROLE ${name} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEDB NOCREATEROLE`,
  );
  try {
    await db.sql(`GRANT CONNECT ON DATABASE ${db.name} TO ${name}`);
    await db.sql(`GRANT USAGE ON SCHEMA public TO ${name}`);
    await db.sql(`GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO ${name}`);
    const [rights] = await db.sql<{ superuser: boolean; temp: boolean; create: boolean }>(
      `SELECT r.rolsuper AS superuser,
              has_database_privilege(r.rolname, current_database(), 'TEMP') AS temp,
              has_schema_privilege(r.rolname, 'public', 'CREATE') AS create
         FROM pg_roles r WHERE r.rolname = ?`,
      [name],
    );
    expect(rights).toEqual({ superuser: false, temp: true, create: false });

    orm = await MikroORM.init({
      ...buildMikroOrmOptions({
        ...db.config,
        database: { ...db.config.database, user: name, password },
      }),
      contextName: 'restricted-role',
    });
    const runner = new MikroOrmTransactionRunner(orm);
    await work({
      runner,
      run: (task) =>
        runner.run(() => {
          const em = runner.transactionalEntityManager();
          return task(sqlOf(em), em);
        }),
    });
  } finally {
    await orm?.close(true);
    await db.sql(`DROP OWNED BY ${name}`);
    await db.sql(`DROP ROLE ${name}`);
  }
}

describe('the trigger functions', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('are every function of the public schema, and each pins its search path with pg_temp last', async () => {
    expect(await functionSettings(db)).toEqual(
      TRIGGER_FUNCTIONS.map((name) => ({ name, config: PINNED, trigger: true })),
    );
  });
});

describe('a role without DDL rights that shadows a table with a temporary one', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('cannot stand in for the house ledger: the entry without counterpart is refused at COMMIT', async () => {
    const { wallet } = await openWallet(db);

    await withRestrictedRole(db, async (role) => {
      await expectViolation(
        role.run(async (sql, em) => {
          await sql(
            'CREATE TEMP TABLE system_ledger_entries (wallet_entry_id uuid) ON COMMIT DROP',
          );
          const { entry } = await insertProcessedTransaction(
            db,
            {
              walletId: wallet.id,
              playerId: wallet.playerId,
              kind: 'BET',
              withoutCounterpart: true,
            },
            em,
          );
          await sql('INSERT INTO pg_temp.system_ledger_entries (wallet_entry_id) VALUES (?)', [
            entry?.id,
          ]);
        }),
        'wallet_ledger_entries_has_counterpart',
      );
    });

    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '100.00',
      reconstructed: '100.00',
      entryCount: 1,
    });
  });

  it('cannot stand in for the wallet ledger: a counterpart of another amount is refused at once', async () => {
    const { wallet } = await openWallet(db);

    await withRestrictedRole(db, async (role) => {
      await expectViolation(
        role.run(async (sql, em) => {
          const { entry } = await insertProcessedTransaction(
            db,
            {
              walletId: wallet.id,
              playerId: wallet.playerId,
              kind: 'BET',
              withoutCounterpart: true,
            },
            em,
          );
          if (entry === undefined) {
            throw new Error('a BET moves the balance');
          }
          // A copy of the 10.00 entry that says 1.00, then the 1.00 counterpart it would mirror.
          await sql(
            'CREATE TEMP TABLE wallet_ledger_entries (LIKE public.wallet_ledger_entries) ON COMMIT DROP',
          );
          await sql(
            `INSERT INTO pg_temp.wallet_ledger_entries
             SELECT id, wallet_id, transaction_id, direction, '1.00', currency, balance_before,
                    balance_after, wallet_version, created_at
               FROM public.wallet_ledger_entries WHERE id = ?`,
            [entry.id],
          );
          await insertRow(
            sql,
            db.orm,
            SystemLedgerEntryRecord,
            counterpartRow(entry, 'STAKES', { amount: '1.00' }),
          );
        }),
        'system_ledger_entries_mirrors_wallet_entry',
      );
    });

    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '100.00',
      reconstructed: '100.00',
      entryCount: 1,
    });
  });

  it('cannot stand in for the ledger behind the balance: a balance without its entry is refused at COMMIT', async () => {
    const { wallet } = await openEmptyWallet(db);

    await withRestrictedRole(db, async (role) => {
      await expectViolation(
        role.run(async (sql) => {
          await sql(
            'CREATE TEMP TABLE wallet_ledger_entries (LIKE public.wallet_ledger_entries) ON COMMIT DROP',
          );
          const at = new Date();
          await sql(
            `INSERT INTO pg_temp.wallet_ledger_entries
               (id, wallet_id, transaction_id, direction, amount, currency, balance_before,
                balance_after, wallet_version, created_at)
             VALUES (?, ?, ?, 'CREDIT', '500.00', 'BRL', '0.00', '500.00', 2, ?)`,
            [newId(), wallet.id, newId(), at],
          );
          await sql('UPDATE wallets SET balance = ?, version = ?, updated_at = ? WHERE id = ?', [
            '500.00',
            2,
            at,
            wallet.id,
          ]);
        }),
        'wallets_balance_has_ledger_entry',
      );
    });

    expect(await walletBalances(db, wallet.id)).toEqual({
      stored: '0.00',
      reconstructed: '0.00',
      entryCount: 0,
    });
  });
});

describe('the migration that pins the functions created before the house ledger', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  const unpinned = async () =>
    (await functionSettings(db)).filter((fn) => fn.config === null).map((fn) => fn.name);

  it('down resets exactly the functions it pinned, and up pins them again', async () => {
    expect(await unpinned()).toEqual([]);

    // By name: later migrations stay applied.
    const reverted = await db.orm.migrator.down(
      Migration20261127101345_pin_trigger_function_search_path.name,
    );

    expect(reverted.map((migration) => migration.name)).toEqual([
      Migration20261127101345_pin_trigger_function_search_path.name,
    ]);
    expect(await unpinned()).toEqual(PINNED_BY_MIGRATION);

    await db.orm.migrator.up();

    expect(await unpinned()).toEqual([]);
  });
});
