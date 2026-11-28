import { describe, expect, it } from 'bun:test';
import { migrationFailureLine } from './migrate.ts';

const SECRET = 'marker-insert into wallets values (player-42, 100.00)';

describe('migrationFailureLine', () => {
  it('adds the migration, the constraint and the table when each is a name, and nothing else', () => {
    const error = Object.assign(new Error(SECRET), {
      code: '23514',
      constraint: 'inbox_messages_payload_hash_format',
      table: 'inbox_messages',
      detail: SECRET,
      where: SECRET,
    });

    const line = migrationFailureLine(
      error,
      'Migration20261128013000_constrain_inbox_payload_hash',
    );

    expect(JSON.parse(line)).toEqual({
      level: 'error',
      msg: 'migration failed',
      errorName: 'Error',
      code: '23514',
      migration: 'Migration20261128013000_constrain_inbox_payload_hash',
      constraint: 'inbox_messages_payload_hash_format',
      table: 'inbox_messages',
    });
    expect(line).not.toContain(SECRET);
  });

  it('leaves out a constraint or a table that is not a name', () => {
    const error = Object.assign(new Error('x'), { constraint: SECRET, table: 42 });

    expect(JSON.parse(migrationFailureLine(error))).toEqual({
      level: 'error',
      msg: 'migration failed',
      errorName: 'Error',
    });
  });
});
