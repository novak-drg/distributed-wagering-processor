import { Migration } from '@mikro-orm/migrations';

// A REFUND of a BET looks up the WIN and LOSS that settled it. Only PROCESSED rows carry
// reference_transaction_id, and the reversal index holds only REFUND and ROLLBACK rows.
export class Migration20261127141848_index_settlement_references extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE INDEX wager_transactions_settlement_reference_idx
  ON wager_transactions (reference_transaction_id)
  WHERE kind IN ('WIN', 'LOSS') AND status = 'PROCESSED';`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP INDEX wager_transactions_settlement_reference_idx;');
  }
}
