import { Migration } from '@mikro-orm/migrations';

// The correlation id of the request that created the transaction, so the worker that resolves a
// PENDING_REFERENCE later carries it. Written on insert only. Rows from before this migration have
// none. The format is the one the HTTP header and the queue attribute must match.
export class Migration20261127190000_add_wager_transaction_correlation_id extends Migration {
  override async up(): Promise<void> {
    this.addSql(`ALTER TABLE wager_transactions
  ADD COLUMN correlation_id text
  CONSTRAINT wager_transactions_correlation_id_format CHECK (correlation_id ~ '^[A-Za-z0-9._:-]{1,128}$');`);
  }

  override async down(): Promise<void> {
    this.addSql('ALTER TABLE wager_transactions DROP COLUMN correlation_id;');
  }
}
