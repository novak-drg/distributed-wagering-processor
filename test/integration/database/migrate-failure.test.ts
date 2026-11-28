import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { migrationFailureLine, watchRunning } from '../../../src/database/migrate.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { markSensitiveText } from '../support/log-hygiene.ts';

// The line a migration that breaks prints (section 5, item 9: the guarantees are in the schema): it
// names the migration, the constraint and the table, and holds no value of the row that broke it.

const BEFORE_THE_HASH_CHECK = 'Migration20261127141848_index_settlement_references';
const HASH_CHECK = 'Migration20261128013000_constrain_inbox_payload_hash';

let db: TestDatabase;

beforeAll(async () => {
  // Migrations stop part way here, so the tables of the ledger check may not exist at drop.
  db = await createTestDatabase({ migrate: false, walletsDivergeOnPurpose: true });
});

afterAll(async () => {
  await db?.drop();
});

describe('migrationFailureLine for a migration the data refuses', () => {
  it('names the migration, the constraint and the table, and none of the row', async () => {
    const stored = `not-a-hash-${newId()}`;
    markSensitiveText(stored);
    await db.orm.migrator.up({ to: BEFORE_THE_HASH_CHECK });
    await db.sql(
      `INSERT INTO inbox_messages (consumer_name, message_id, payload_hash, received_at)
       VALUES ('wager-consumer', ?, ?, now())`,
      [`message-${newId()}`, stored],
    );
    const running = watchRunning(db.orm.migrator);

    const error = await db.orm.migrator.up().then(
      () => undefined,
      (thrown: unknown) => thrown,
    );

    expect(error).toBeDefined();
    const line = migrationFailureLine(error, running());
    expect(JSON.parse(line)).toEqual({
      level: 'error',
      msg: 'migration failed',
      errorName: 'CheckConstraintViolationException',
      code: '23514',
      migration: HASH_CHECK,
      constraint: 'inbox_messages_payload_hash_format',
      table: 'inbox_messages',
    });
    expect(line).not.toContain(stored);
  });
});
