import { Migration } from '@mikro-orm/migrations';

// A trigger function resolves table names when it runs, with the search path of the session that
// writes, where pg_temp comes first unless named. Pinning it, with pg_temp last, keeps a temporary
// table of the same name from standing in for a table the function reads.
export class Migration20261127101345_pin_trigger_function_search_path extends Migration {
  override async up(): Promise<void> {
    this.addSql('ALTER FUNCTION wallets_guard() SET search_path = public, pg_temp;');
    this.addSql('ALTER FUNCTION wager_transactions_guard() SET search_path = public, pg_temp;');
    this.addSql(
      'ALTER FUNCTION wallet_ledger_entries_append_only() SET search_path = public, pg_temp;',
    );
    this.addSql(
      'ALTER FUNCTION wallet_ledger_entries_match_sources() SET search_path = public, pg_temp;',
    );
    this.addSql('ALTER FUNCTION wallets_require_ledger_entry() SET search_path = public, pg_temp;');
    this.addSql(
      'ALTER FUNCTION wager_transactions_require_ledger_entry() SET search_path = public, pg_temp;',
    );
  }

  override async down(): Promise<void> {
    this.addSql('ALTER FUNCTION wager_transactions_require_ledger_entry() RESET search_path;');
    this.addSql('ALTER FUNCTION wallets_require_ledger_entry() RESET search_path;');
    this.addSql('ALTER FUNCTION wallet_ledger_entries_match_sources() RESET search_path;');
    this.addSql('ALTER FUNCTION wallet_ledger_entries_append_only() RESET search_path;');
    this.addSql('ALTER FUNCTION wager_transactions_guard() RESET search_path;');
    this.addSql('ALTER FUNCTION wallets_guard() RESET search_path;');
  }
}
