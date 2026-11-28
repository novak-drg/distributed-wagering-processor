import { Migration } from '@mikro-orm/migrations';

// wager_transactions.payload_hash already has to be a lowercase SHA-256 in hex; the inbox keeps the
// same hash and only required it to be non-blank.
export class Migration20261128013000_constrain_inbox_payload_hash extends Migration {
  override async up(): Promise<void> {
    this.addSql(`ALTER TABLE inbox_messages
  ADD CONSTRAINT inbox_messages_payload_hash_format CHECK (payload_hash ~ '^[0-9a-f]{64}$');`);
  }

  override async down(): Promise<void> {
    this.addSql('ALTER TABLE inbox_messages DROP CONSTRAINT inbox_messages_payload_hash_format;');
  }
}
