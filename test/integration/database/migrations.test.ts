import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import type { EntityName } from '@mikro-orm/core';
import type { Migration } from '@mikro-orm/migrations';
import { Migration20261126190000_create_wallets } from '../../../migrations/Migration20261126190000_create_wallets.ts';
import { Migration20261126190100_create_wager_transactions } from '../../../migrations/Migration20261126190100_create_wager_transactions.ts';
import { Migration20261126190200_create_wallet_ledger_entries } from '../../../migrations/Migration20261126190200_create_wallet_ledger_entries.ts';
import { Migration20261126190300_create_messaging_tables } from '../../../migrations/Migration20261126190300_create_messaging_tables.ts';
import { Migration20261127084945_create_system_ledger_entries } from '../../../migrations/Migration20261127084945_create_system_ledger_entries.ts';
import { Migration20261127101345_pin_trigger_function_search_path } from '../../../migrations/Migration20261127101345_pin_trigger_function_search_path.ts';
import { Migration20261127141848_index_settlement_references } from '../../../migrations/Migration20261127141848_index_settlement_references.ts';
import { Migration20261127190000_add_wager_transaction_correlation_id } from '../../../migrations/Migration20261127190000_add_wager_transaction_correlation_id.ts';
import { Migration20261128013000_constrain_inbox_payload_hash } from '../../../migrations/Migration20261128013000_constrain_inbox_payload_hash.ts';
import { Migration20261128110000_guard_inbox_and_outbox_messages } from '../../../migrations/Migration20261128110000_guard_inbox_and_outbox_messages.ts';
import { InboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/inbox-message.record.ts';
import { OutboxMessageRecord } from '../../../src/messaging/infrastructure/persistence/outbox-message.record.ts';
import { WagerTransactionRecord } from '../../../src/wagering/infrastructure/persistence/wager-transaction.record.ts';
import { SystemLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/system-ledger-entry.record.ts';
import { WalletRecord } from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { WalletLedgerEntryRecord } from '../../../src/wallet/infrastructure/persistence/wallet-ledger-entry.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { insertTransaction, newId, openEmptyWallet, openWallet } from '../support/fixtures.ts';

const MIGRATIONS = [
  Migration20261126190000_create_wallets,
  Migration20261126190100_create_wager_transactions,
  Migration20261126190200_create_wallet_ledger_entries,
  Migration20261126190300_create_messaging_tables,
  Migration20261127084945_create_system_ledger_entries,
  Migration20261127101345_pin_trigger_function_search_path,
  Migration20261127141848_index_settlement_references,
  Migration20261127190000_add_wager_transaction_correlation_id,
  Migration20261128013000_constrain_inbox_payload_hash,
  Migration20261128110000_guard_inbox_and_outbox_messages,
] as const;

const MIGRATION_NAMES = MIGRATIONS.map((migration) => migration.name);

/** Every application object in the public schema, as the catalog describes it. */
interface Catalog {
  tables: string[];
  /** `table.column type` plus ` not null` when it applies. */
  columns: string[];
  functions: string[];
  /** pg_get_triggerdef output. */
  triggers: string[];
  /** pg_indexes.indexdef output. */
  indexes: string[];
  /** `table.constraint`, including the constraint triggers. */
  constraints: string[];
}

const TIMESTAMP = 'timestamp(3) with time zone';

// What each migration adds, in order. The definitions are PostgreSQL's normalized form.
const MIGRATION_OBJECTS: Catalog[] = [
  {
    tables: ['wallets'],
    columns: [
      'wallets.id uuid not null',
      'wallets.player_id character varying(100) not null',
      'wallets.currency character varying(3) not null',
      'wallets.balance numeric(19,2) not null',
      'wallets.version integer not null',
      `wallets.created_at ${TIMESTAMP} not null`,
      `wallets.updated_at ${TIMESTAMP} not null`,
    ],
    functions: ['wallets_guard'],
    triggers: [
      'CREATE TRIGGER wallets_guard BEFORE INSERT OR DELETE OR UPDATE ON public.wallets FOR EACH ROW EXECUTE FUNCTION wallets_guard()',
    ],
    indexes: [
      'CREATE UNIQUE INDEX wallets_pkey ON public.wallets USING btree (id)',
      'CREATE UNIQUE INDEX wallets_player_currency_key ON public.wallets USING btree (player_id, currency)',
    ],
    constraints: [
      'wallets.wallets_pkey',
      'wallets.wallets_player_currency_key',
      'wallets.wallets_player_id_not_blank',
      'wallets.wallets_currency_format',
      'wallets.wallets_balance_non_negative',
      'wallets.wallets_version_positive',
    ],
  },
  {
    tables: ['wager_transactions'],
    columns: [
      'wager_transactions.id uuid not null',
      'wager_transactions.provider_id character varying(100) not null',
      'wager_transactions.external_transaction_id character varying(100) not null',
      'wager_transactions.idempotency_key character varying(255) not null',
      'wager_transactions.payload_hash character varying(64) not null',
      'wager_transactions.wallet_id uuid not null',
      'wager_transactions.player_id character varying(100) not null',
      'wager_transactions.round_id character varying(100) not null',
      'wager_transactions.game_id character varying(100) not null',
      'wager_transactions.kind character varying(20) not null',
      'wager_transactions.amount numeric(19,2) not null',
      'wager_transactions.currency character varying(3) not null',
      'wager_transactions.reference_external_transaction_id character varying(100)',
      'wager_transactions.status character varying(20) not null',
      'wager_transactions.reference_transaction_id uuid',
      'wager_transactions.failure_code character varying(50)',
      'wager_transactions.observed_balance_amount numeric(19,2)',
      'wager_transactions.observed_balance_currency character varying(3)',
      'wager_transactions.attempts integer not null',
      `wager_transactions.next_attempt_at ${TIMESTAMP}`,
      `wager_transactions.created_at ${TIMESTAMP} not null`,
      `wager_transactions.processed_at ${TIMESTAMP}`,
    ],
    functions: ['wager_transactions_guard'],
    triggers: [
      'CREATE TRIGGER wager_transactions_guard BEFORE DELETE OR UPDATE ON public.wager_transactions FOR EACH ROW EXECUTE FUNCTION wager_transactions_guard()',
    ],
    indexes: [
      'CREATE UNIQUE INDEX wager_transactions_pkey ON public.wager_transactions USING btree (id)',
      'CREATE UNIQUE INDEX wager_transactions_provider_external_key ON public.wager_transactions USING btree (provider_id, external_transaction_id)',
      'CREATE UNIQUE INDEX wager_transactions_idempotency_key_key ON public.wager_transactions USING btree (idempotency_key)',
      "CREATE UNIQUE INDEX wager_transactions_single_reversal_key ON public.wager_transactions USING btree (reference_transaction_id) WHERE (((kind)::text = ANY ((ARRAY['REFUND'::character varying, 'ROLLBACK'::character varying])::text[])) AND ((status)::text = 'PROCESSED'::text))",
      "CREATE UNIQUE INDEX wager_transactions_opening_wallet_key ON public.wager_transactions USING btree (wallet_id) WHERE ((kind)::text = 'OPENING'::text)",
      "CREATE INDEX wager_transactions_due_reference_idx ON public.wager_transactions USING btree (next_attempt_at) WHERE ((status)::text = 'PENDING_REFERENCE'::text)",
    ],
    constraints: [
      'wager_transactions.wager_transactions_pkey',
      'wager_transactions.wager_transactions_provider_external_key',
      'wager_transactions.wager_transactions_idempotency_key_key',
      'wager_transactions.wager_transactions_wallet_fkey',
      'wager_transactions.wager_transactions_reference_fkey',
      'wager_transactions.wager_transactions_identifiers_not_blank',
      'wager_transactions.wager_transactions_payload_hash_format',
      'wager_transactions.wager_transactions_kind_valid',
      'wager_transactions.wager_transactions_status_valid',
      'wager_transactions.wager_transactions_amount_positive',
      'wager_transactions.wager_transactions_currency_format',
      'wager_transactions.wager_transactions_attempts_non_negative',
      'wager_transactions.wager_transactions_reference_by_kind',
      'wager_transactions.wager_transactions_internal_provider_is_opening',
      'wager_transactions.wager_transactions_opening_is_processed',
      'wager_transactions.wager_transactions_processed_at_matches_status',
      'wager_transactions.wager_transactions_failure_code_matches_status',
      'wager_transactions.wager_transactions_failure_code_format',
      'wager_transactions.wager_transactions_next_attempt_matches_status',
      'wager_transactions.wager_transactions_pending_reference_has_reference',
      'wager_transactions.wager_transactions_reference_link_matches_status',
      'wager_transactions.wager_transactions_no_self_reference',
      'wager_transactions.wager_transactions_observed_balance_pair',
      'wager_transactions.wager_transactions_observed_balance_non_negative',
      'wager_transactions.wager_transactions_observed_balance_currency_format',
      'wager_transactions.wager_transactions_observed_balance_matches_status',
    ],
  },
  {
    tables: ['wallet_ledger_entries'],
    columns: [
      'wallet_ledger_entries.id uuid not null',
      'wallet_ledger_entries.wallet_id uuid not null',
      'wallet_ledger_entries.transaction_id uuid not null',
      'wallet_ledger_entries.direction character varying(6) not null',
      'wallet_ledger_entries.amount numeric(19,2) not null',
      'wallet_ledger_entries.currency character varying(3) not null',
      'wallet_ledger_entries.balance_before numeric(19,2) not null',
      'wallet_ledger_entries.balance_after numeric(19,2) not null',
      'wallet_ledger_entries.wallet_version integer not null',
      `wallet_ledger_entries.created_at ${TIMESTAMP} not null`,
    ],
    functions: [
      'wallet_ledger_entries_append_only',
      'wallet_ledger_entries_match_sources',
      'wallets_require_ledger_entry',
      'wager_transactions_require_ledger_entry',
    ],
    triggers: [
      'CREATE TRIGGER wallet_ledger_entries_no_update_delete BEFORE DELETE OR UPDATE ON public.wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_append_only()',
      'CREATE TRIGGER wallet_ledger_entries_no_truncate BEFORE TRUNCATE ON public.wallet_ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION wallet_ledger_entries_append_only()',
      'CREATE TRIGGER wallet_ledger_entries_match_sources BEFORE INSERT ON public.wallet_ledger_entries FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_match_sources()',
      'CREATE CONSTRAINT TRIGGER wallets_balance_has_ledger_entry_on_insert AFTER INSERT ON public.wallets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((new.balance > (0)::numeric)) EXECUTE FUNCTION wallets_require_ledger_entry()',
      'CREATE CONSTRAINT TRIGGER wallets_balance_has_ledger_entry_on_update AFTER UPDATE ON public.wallets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((old.balance IS DISTINCT FROM new.balance)) EXECUTE FUNCTION wallets_require_ledger_entry()',
      "CREATE CONSTRAINT TRIGGER wager_transactions_processed_has_ledger_entry_on_insert AFTER INSERT ON public.wager_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((((new.status)::text = 'PROCESSED'::text) AND ((new.kind)::text <> 'LOSS'::text))) EXECUTE FUNCTION wager_transactions_require_ledger_entry()",
      "CREATE CONSTRAINT TRIGGER wager_transactions_processed_has_ledger_entry_on_update AFTER UPDATE ON public.wager_transactions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW WHEN ((((new.status)::text = 'PROCESSED'::text) AND ((old.status)::text <> 'PROCESSED'::text) AND ((new.kind)::text <> 'LOSS'::text))) EXECUTE FUNCTION wager_transactions_require_ledger_entry()",
    ],
    indexes: [
      'CREATE UNIQUE INDEX wallet_ledger_entries_pkey ON public.wallet_ledger_entries USING btree (id)',
      'CREATE UNIQUE INDEX wallet_ledger_entries_wallet_version_key ON public.wallet_ledger_entries USING btree (wallet_id, wallet_version)',
      'CREATE UNIQUE INDEX wallet_ledger_entries_transaction_wallet_key ON public.wallet_ledger_entries USING btree (transaction_id, wallet_id)',
    ],
    constraints: [
      'wallet_ledger_entries.wallet_ledger_entries_pkey',
      'wallet_ledger_entries.wallet_ledger_entries_wallet_version_key',
      'wallet_ledger_entries.wallet_ledger_entries_transaction_wallet_key',
      'wallet_ledger_entries.wallet_ledger_entries_wallet_fkey',
      'wallet_ledger_entries.wallet_ledger_entries_transaction_fkey',
      'wallet_ledger_entries.wallet_ledger_entries_direction_valid',
      'wallet_ledger_entries.wallet_ledger_entries_amount_positive',
      'wallet_ledger_entries.wallet_ledger_entries_currency_format',
      'wallet_ledger_entries.wallet_ledger_entries_balances_non_negative',
      'wallet_ledger_entries.wallet_ledger_entries_arithmetic',
      'wallet_ledger_entries.wallet_ledger_entries_wallet_version_positive',
      'wallets.wallets_balance_has_ledger_entry_on_insert',
      'wallets.wallets_balance_has_ledger_entry_on_update',
      'wager_transactions.wager_transactions_processed_has_ledger_entry_on_insert',
      'wager_transactions.wager_transactions_processed_has_ledger_entry_on_update',
    ],
  },
  {
    tables: ['inbox_messages', 'outbox_messages'],
    columns: [
      'inbox_messages.consumer_name character varying(100) not null',
      'inbox_messages.message_id character varying(255) not null',
      'inbox_messages.payload_hash character varying(64) not null',
      `inbox_messages.received_at ${TIMESTAMP} not null`,
      `inbox_messages.processed_at ${TIMESTAMP}`,
      'outbox_messages.id uuid not null',
      'outbox_messages.aggregate_id uuid not null',
      'outbox_messages.event_type character varying(100) not null',
      'outbox_messages.payload jsonb not null',
      `outbox_messages.occurred_at ${TIMESTAMP} not null`,
      'outbox_messages.attempts integer not null',
      `outbox_messages.next_attempt_at ${TIMESTAMP}`,
      `outbox_messages.published_at ${TIMESTAMP}`,
    ],
    functions: [],
    triggers: [],
    indexes: [
      'CREATE UNIQUE INDEX inbox_messages_pkey ON public.inbox_messages USING btree (consumer_name, message_id)',
      'CREATE UNIQUE INDEX outbox_messages_pkey ON public.outbox_messages USING btree (id)',
      'CREATE INDEX outbox_messages_pending_idx ON public.outbox_messages USING btree (occurred_at, id) WHERE (published_at IS NULL)',
    ],
    constraints: [
      'inbox_messages.inbox_messages_pkey',
      'inbox_messages.inbox_messages_identifiers_not_blank',
      'outbox_messages.outbox_messages_pkey',
      'outbox_messages.outbox_messages_event_type_not_blank',
      'outbox_messages.outbox_messages_payload_is_object',
      'outbox_messages.outbox_messages_attempts_non_negative',
      'outbox_messages.outbox_messages_published_has_no_retry',
    ],
  },
  {
    tables: ['system_ledger_entries'],
    columns: [
      'system_ledger_entries.wallet_entry_id uuid not null',
      'system_ledger_entries.transaction_id uuid not null',
      'system_ledger_entries.account character varying(20) not null',
      'system_ledger_entries.direction character varying(6) not null',
      'system_ledger_entries.amount numeric(19,2) not null',
      'system_ledger_entries.currency character varying(3) not null',
      `system_ledger_entries.created_at ${TIMESTAMP} not null`,
    ],
    functions: [
      'system_ledger_entries_append_only',
      'system_ledger_entries_mirror_wallet_entry',
      'wallet_ledger_entries_require_counterpart',
    ],
    triggers: [
      'CREATE TRIGGER system_ledger_entries_no_update_delete BEFORE DELETE OR UPDATE ON public.system_ledger_entries FOR EACH ROW EXECUTE FUNCTION system_ledger_entries_append_only()',
      'CREATE TRIGGER system_ledger_entries_no_truncate BEFORE TRUNCATE ON public.system_ledger_entries FOR EACH STATEMENT EXECUTE FUNCTION system_ledger_entries_append_only()',
      'CREATE TRIGGER system_ledger_entries_mirror_wallet_entry BEFORE INSERT ON public.system_ledger_entries FOR EACH ROW EXECUTE FUNCTION system_ledger_entries_mirror_wallet_entry()',
      'CREATE CONSTRAINT TRIGGER wallet_ledger_entries_has_counterpart AFTER INSERT ON public.wallet_ledger_entries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_require_counterpart()',
    ],
    indexes: [
      'CREATE UNIQUE INDEX system_ledger_entries_pkey ON public.system_ledger_entries USING btree (wallet_entry_id)',
    ],
    constraints: [
      'system_ledger_entries.system_ledger_entries_pkey',
      'system_ledger_entries.system_ledger_entries_wallet_entry_fkey',
      'system_ledger_entries.system_ledger_entries_transaction_fkey',
      'system_ledger_entries.system_ledger_entries_account_valid',
      'system_ledger_entries.system_ledger_entries_direction_valid',
      'system_ledger_entries.system_ledger_entries_amount_positive',
      'system_ledger_entries.system_ledger_entries_currency_format',
      'wallet_ledger_entries.wallet_ledger_entries_has_counterpart',
    ],
  },
  // Only settings of functions that already exist.
  { tables: [], columns: [], functions: [], triggers: [], indexes: [], constraints: [] },
  {
    tables: [],
    columns: [],
    functions: [],
    triggers: [],
    indexes: [
      "CREATE INDEX wager_transactions_settlement_reference_idx ON public.wager_transactions USING btree (reference_transaction_id) WHERE (((kind)::text = ANY ((ARRAY['WIN'::character varying, 'LOSS'::character varying])::text[])) AND ((status)::text = 'PROCESSED'::text))",
    ],
    constraints: [],
  },
  {
    tables: [],
    columns: ['wager_transactions.correlation_id text'],
    functions: [],
    triggers: [],
    indexes: [],
    constraints: ['wager_transactions.wager_transactions_correlation_id_format'],
  },
  {
    tables: [],
    columns: [],
    functions: [],
    triggers: [],
    indexes: [],
    constraints: ['inbox_messages.inbox_messages_payload_hash_format'],
  },
  {
    tables: [],
    columns: [],
    functions: ['inbox_messages_guard', 'outbox_messages_guard'],
    triggers: [
      'CREATE TRIGGER inbox_messages_guard BEFORE DELETE OR UPDATE ON public.inbox_messages FOR EACH ROW EXECUTE FUNCTION inbox_messages_guard()',
      'CREATE TRIGGER inbox_messages_no_truncate BEFORE TRUNCATE ON public.inbox_messages FOR EACH STATEMENT EXECUTE FUNCTION inbox_messages_guard()',
      'CREATE TRIGGER outbox_messages_guard BEFORE DELETE OR UPDATE ON public.outbox_messages FOR EACH ROW EXECUTE FUNCTION outbox_messages_guard()',
      'CREATE TRIGGER outbox_messages_no_truncate BEFORE TRUNCATE ON public.outbox_messages FOR EACH STATEMENT EXECUTE FUNCTION outbox_messages_guard()',
    ],
    indexes: [],
    constraints: [],
  },
];

/** The catalog expected once the first `count` migrations are applied. */
function expectedAfter(count: number): Catalog {
  const applied = MIGRATION_OBJECTS.slice(0, count);
  const pick = (key: keyof Catalog) => applied.flatMap((part) => part[key]).sort();
  return {
    tables: pick('tables'),
    columns: pick('columns'),
    functions: pick('functions'),
    triggers: pick('triggers'),
    indexes: pick('indexes'),
    constraints: pick('constraints'),
  };
}

// The migrator's own bookkeeping table is not an application object.
const NOT_MIGRATOR = `<> 'schema_migrations'`;

async function readCatalog(db: TestDatabase): Promise<Catalog> {
  const names = async (query: string) =>
    (await db.sql<{ name: string }>(query)).map((row) => row.name).sort();
  return {
    tables: await names(
      `SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name ${NOT_MIGRATOR}`,
    ),
    columns: await names(
      `SELECT c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
              || CASE WHEN a.attnotnull THEN ' not null' ELSE '' END AS name
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname ${NOT_MIGRATOR}
          AND a.attnum > 0 AND NOT a.attisdropped`,
    ),
    functions: await names(
      `SELECT p.proname AS name FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'`,
    ),
    triggers: await names(
      `SELECT pg_get_triggerdef(t.oid) AS name FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal`,
    ),
    indexes: await names(
      `SELECT indexdef AS name FROM pg_indexes
        WHERE schemaname = 'public' AND tablename ${NOT_MIGRATOR}`,
    ),
    // contype 'n' (NOT NULL) only exists from PostgreSQL 18 on; nullability is in `columns`.
    constraints: await names(
      `SELECT cl.relname || '.' || c.conname AS name FROM pg_constraint c
         JOIN pg_class cl ON cl.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = 'public' AND cl.relname ${NOT_MIGRATOR} AND c.contype <> 'n'`,
    ),
  };
}

/** The SQL each migration's up() hands to the migrator, read without touching the database. */
async function upStatements(db: TestDatabase): Promise<string[]> {
  const statements: string[] = [];
  for (const MigrationClass of MIGRATIONS) {
    const migration: Migration = new MigrationClass(db.orm.driver, db.orm.config);
    await migration.up();
    for (const query of migration.getQueries()) {
      if (typeof query !== 'string') {
        throw new Error('migrations must add plain SQL strings');
      }
      statements.push(query);
    }
  }
  return statements;
}

describe('migrations', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    // Migrations go down and up here, so the tables of the ledger check may not exist at drop.
    db = await createTestDatabase({ migrate: false, walletsDivergeOnPurpose: true });
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('starts from a database without application objects', async () => {
    expect(await readCatalog(db)).toEqual(expectedAfter(0));
    expect(await db.orm.migrator.getPending()).toHaveLength(MIGRATIONS.length);
  });

  it('up applies every migration in order and creates every table, function, trigger, index and constraint', async () => {
    const applied = await db.orm.migrator.up();

    expect(applied.map((migration) => migration.name)).toEqual(MIGRATION_NAMES);
    expect(await readCatalog(db)).toEqual(expectedAfter(MIGRATIONS.length));
  });

  it('leaves no DEFAULT on any column', async () => {
    const withDefault = await db.sql(
      `SELECT c.relname, a.attname FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname ${NOT_MIGRATOR}
          AND a.attnum > 0 AND a.atthasdef`,
    );

    expect(withDefault).toEqual([]);
  });

  it('stores every function body exactly as the migration wrote it', async () => {
    const bodies = new Map<string, string>();
    for (const statement of await upStatements(db)) {
      const match =
        /^CREATE FUNCTION (\w+)\(\) RETURNS trigger LANGUAGE plpgsql(?:\s+SET search_path = public, pg_temp)? AS \$\$([\s\S]*)\$\$;$/.exec(
          statement,
        );
      if (match?.[1] !== undefined && match[2] !== undefined) {
        bodies.set(match[1], match[2]);
      }
    }
    const stored = await db.sql<{ proname: string; prosrc: string }>(
      `SELECT p.proname, p.prosrc FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'`,
    );

    expect([...bodies.keys()].sort()).toEqual(expectedAfter(MIGRATIONS.length).functions);
    expect(stored).toHaveLength(bodies.size);
    for (const { proname, prosrc } of stored) {
      expect(prosrc).toBe(bodies.get(proname) as string);
    }
  });

  it('writes migrations by the rules that keep the SQL intact: no placeholder, no backslash', async () => {
    for (const statement of await upStatements(db)) {
      expect(statement).not.toContain('?');
      expect(statement).not.toContain('\\');
    }
  });

  it('maps every ORM record to exactly the columns of its table', async () => {
    const mappedColumns = <T extends object>(record: EntityName<T>) => {
      const meta = db.orm.getMetadata().get(record);
      return [meta.tableName, meta.props.flatMap((prop) => prop.fieldNames).sort()] as const;
    };
    const records = [
      mappedColumns(WalletRecord),
      mappedColumns(WalletLedgerEntryRecord),
      mappedColumns(SystemLedgerEntryRecord),
      mappedColumns(WagerTransactionRecord),
      mappedColumns(InboxMessageRecord),
      mappedColumns(OutboxMessageRecord),
    ];
    const columnsByTable = new Map<string, string[]>();
    for (const column of expectedAfter(MIGRATIONS.length).columns) {
      const [table, name] = (column.split(' ')[0] as string).split('.') as [string, string];
      columnsByTable.set(table, [...(columnsByTable.get(table) ?? []), name]);
    }

    expect(records.map(([table]) => table).sort()).toEqual(expectedAfter(MIGRATIONS.length).tables);
    for (const [table, mapped] of records) {
      expect(mapped).toEqual((columnsByTable.get(table) ?? []).sort());
    }
    expect(db.orm.getMetadata().get(InboxMessageRecord).primaryKeys).toEqual([
      'consumerName',
      'messageId',
    ]);
    expect(db.orm.getMetadata().get(SystemLedgerEntryRecord).primaryKeys).toEqual([
      'walletEntryId',
    ]);
  });

  it('down reverts one migration at a time, exactly what its up created, until nothing is left', async () => {
    for (let remaining = MIGRATIONS.length - 1; remaining >= 0; remaining -= 1) {
      const reverted = await db.orm.migrator.down();

      expect(reverted.map((migration) => migration.name)).toEqual([
        MIGRATION_NAMES[remaining] as string,
      ]);
      expect(await readCatalog(db)).toEqual(expectedAfter(remaining));
    }
    expect(await db.orm.migrator.getExecuted()).toEqual([]);
  });

  it('up works again after a full rollback', async () => {
    const applied = await db.orm.migrator.up();

    expect(applied.map((migration) => migration.name)).toEqual(MIGRATION_NAMES);
    expect(await readCatalog(db)).toEqual(expectedAfter(MIGRATIONS.length));
  });
});

describe('ORM records against the migrated schema', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('reads numeric(19,2) as a string with two decimals and accepts a string on write', async () => {
    const { wallet } = await openEmptyWallet(db);
    const written = [
      ['7.5', '7.50'],
      ['10', '10.00'],
      ['0.01', '0.01'],
      // Above 2^53: a float would lose the last digits.
      ['99999999999999999.99', '99999999999999999.99'],
    ] as const;
    for (const [amount, expected] of written) {
      const row = await insertTransaction(db, {
        walletId: wallet.id,
        playerId: wallet.playerId,
        amount,
      });
      const read = await db.orm.em.fork().findOneOrFail(WagerTransactionRecord, row.id);

      expect(typeof read.amount).toBe('string');
      expect(read.amount).toBe(expected);
    }
  });

  it('reads a balance written by the opening as the same decimal string', async () => {
    const { wallet, openingEntry } = await openWallet(db, { balance: '100.50' });
    const read = await db.orm.em.fork().findOneOrFail(WalletRecord, wallet.id);
    const entry = await db.orm.em
      .fork()
      .findOneOrFail(WalletLedgerEntryRecord, openingEntry?.id as string);
    const counterpart = await db.orm.em
      .fork()
      .findOneOrFail(SystemLedgerEntryRecord, openingEntry?.id as string);

    expect(read.balance).toBe('100.50');
    expect([entry.amount, entry.balanceBefore, entry.balanceAfter]).toEqual([
      '100.50',
      '0.00',
      '100.50',
    ]);
    expect([counterpart.amount, counterpart.account, counterpart.direction]).toEqual([
      '100.50',
      'FUNDING',
      'DEBIT',
    ]);
    expect(counterpart.createdAt.getTime()).toBe(entry.createdAt.getTime());
  });

  it('round-trips timestamptz(3) as a Date to the millisecond', async () => {
    const at = new Date('2026-11-26T19:00:00.123Z');
    const { wallet } = await openEmptyWallet(db, { at });
    const read = await db.orm.em.fork().findOneOrFail(WalletRecord, wallet.id);

    expect(read.createdAt).toBeInstanceOf(Date);
    expect(read.createdAt.toISOString()).toBe('2026-11-26T19:00:00.123Z');
    expect(read.updatedAt.getTime()).toBe(at.getTime());
  });

  it('reads NULL columns back as null', async () => {
    const { wallet } = await openEmptyWallet(db);
    const row = await insertTransaction(db, { walletId: wallet.id, playerId: wallet.playerId });
    const read = await db.orm.em.fork().findOneOrFail(WagerTransactionRecord, row.id);

    expect(read.referenceExternalTransactionId).toBeNull();
    expect(read.referenceTransactionId).toBeNull();
    expect(read.failureCode).toBeNull();
    expect(read.observedBalanceAmount).toBeNull();
    expect(read.observedBalanceCurrency).toBeNull();
    expect(read.nextAttemptAt).toBeNull();
    expect(read.processedAt).toBeNull();
  });

  it('round-trips a jsonb payload as the same object', async () => {
    const id = newId();
    const payload = { eventId: id, data: { amount: '25.00', tags: ['a', 'b'], nested: { n: 1 } } };
    await db.orm.em.fork().insert(OutboxMessageRecord, {
      id,
      aggregateId: newId(),
      eventType: 'WalletBalanceChanged',
      payload,
      occurredAt: new Date(),
      attempts: 0,
      nextAttemptAt: null,
      publishedAt: null,
    });
    const read = await db.orm.em.fork().findOneOrFail(OutboxMessageRecord, id);

    expect(read.payload).toEqual(payload);
  });

  it('finds an inbox row by its composite key', async () => {
    const messageId = `message-${newId()}`;
    const receivedAt = new Date();
    await db.orm.em.fork().insert(InboxMessageRecord, {
      consumerName: 'wager-consumer',
      messageId,
      payloadHash: 'a'.repeat(64),
      receivedAt,
      processedAt: null,
    });

    const found = await db.orm.em
      .fork()
      .findOne(InboxMessageRecord, { consumerName: 'wager-consumer', messageId });
    const otherConsumer = await db.orm.em
      .fork()
      .findOne(InboxMessageRecord, { consumerName: 'other-consumer', messageId });

    expect(found?.receivedAt.getTime()).toBe(receivedAt.getTime());
    expect(otherConsumer).toBeNull();
  });
});
