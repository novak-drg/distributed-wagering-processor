import { Migration } from '@mikro-orm/migrations';

export class Migration20261127084945_create_system_ledger_entries extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE TABLE system_ledger_entries (
  wallet_entry_id uuid           NOT NULL,
  transaction_id  uuid           NOT NULL,
  account         varchar(20)    NOT NULL,
  direction       varchar(6)     NOT NULL,
  amount          numeric(19,2)  NOT NULL,
  currency        varchar(3)     NOT NULL,
  created_at      timestamptz(3) NOT NULL,
  CONSTRAINT system_ledger_entries_pkey PRIMARY KEY (wallet_entry_id),
  CONSTRAINT system_ledger_entries_wallet_entry_fkey FOREIGN KEY (wallet_entry_id)
    REFERENCES wallet_ledger_entries (id) ON DELETE RESTRICT,
  CONSTRAINT system_ledger_entries_transaction_fkey FOREIGN KEY (transaction_id)
    REFERENCES wager_transactions (id) ON DELETE RESTRICT,
  CONSTRAINT system_ledger_entries_account_valid CHECK (account IN ('FUNDING', 'STAKES', 'PAYOUTS')),
  CONSTRAINT system_ledger_entries_direction_valid CHECK (direction IN ('DEBIT', 'CREDIT')),
  CONSTRAINT system_ledger_entries_amount_positive CHECK (amount > 0 AND amount <> 'NaN'),
  CONSTRAINT system_ledger_entries_currency_format CHECK (currency ~ '^[A-Z]{3}$')
);`);

    // Every function pins its search path with pg_temp last, so a temporary table of the same
    // name never stands in for a ledger table.
    this.addSql(`CREATE FUNCTION system_ledger_entries_append_only() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'system_ledger_entries is append-only'
    USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'system_ledger_entries_append_only', TABLE = 'system_ledger_entries';
END $$;`);
    this.addSql(`CREATE TRIGGER system_ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON system_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION system_ledger_entries_append_only();`);
    this.addSql(`CREATE TRIGGER system_ledger_entries_no_truncate
  BEFORE TRUNCATE ON system_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION system_ledger_entries_append_only();`);

    this.addSql(`CREATE FUNCTION system_ledger_entries_mirror_wallet_entry() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
DECLARE
  e wallet_ledger_entries%ROWTYPE;
  t wager_transactions%ROWTYPE;
  reference_kind text;
  expected_account text;
BEGIN
  SELECT * INTO e FROM wallet_ledger_entries WHERE id = NEW.wallet_entry_id;
  IF NOT FOUND
     OR e.transaction_id <> NEW.transaction_id
     OR e.amount <> NEW.amount
     OR e.currency <> NEW.currency
     OR e.direction = NEW.direction THEN
    RAISE EXCEPTION 'system entry does not mirror its wallet entry'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'system_ledger_entries_mirrors_wallet_entry', TABLE = 'system_ledger_entries';
  END IF;
  SELECT * INTO t FROM wager_transactions WHERE id = NEW.transaction_id;
  IF t.kind = 'ROLLBACK' THEN
    SELECT kind INTO reference_kind FROM wager_transactions WHERE id = t.reference_transaction_id;
  END IF;
  expected_account := CASE
    WHEN t.kind = 'OPENING' THEN 'FUNDING'
    WHEN t.kind IN ('BET', 'REFUND') THEN 'STAKES'
    WHEN t.kind = 'WIN' THEN 'PAYOUTS'
    WHEN t.kind = 'ROLLBACK' AND reference_kind IN ('BET', 'REFUND') THEN 'STAKES'
    WHEN t.kind = 'ROLLBACK' AND reference_kind = 'WIN' THEN 'PAYOUTS'
    ELSE NULL
  END;
  IF expected_account IS NULL OR expected_account IS DISTINCT FROM NEW.account THEN
    RAISE EXCEPTION 'system entry account does not match the transaction kind'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'system_ledger_entries_account_matches_kind', TABLE = 'system_ledger_entries';
  END IF;
  RETURN NEW;
END $$;`);
    this.addSql(`CREATE TRIGGER system_ledger_entries_mirror_wallet_entry
  BEFORE INSERT ON system_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION system_ledger_entries_mirror_wallet_entry();`);

    this.addSql(`CREATE FUNCTION wallet_ledger_entries_require_counterpart() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM system_ledger_entries s WHERE s.wallet_entry_id = NEW.id) THEN
    RAISE EXCEPTION 'a wallet entry needs its system counterpart'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_has_counterpart', TABLE = 'wallet_ledger_entries';
  END IF;
  RETURN NULL;
END $$;`);
    this.addSql(`CREATE CONSTRAINT TRIGGER wallet_ledger_entries_has_counterpart
  AFTER INSERT ON wallet_ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_require_counterpart();`);

    // Entries written before this migration get their counterpart by the same rule, checked by the
    // trigger. An entry the rule does not cover gets no account, and the trigger refuses it by name.
    this.addSql(`INSERT INTO system_ledger_entries
  (wallet_entry_id, transaction_id, account, direction, amount, currency, created_at)
SELECT e.id, e.transaction_id,
       CASE
         WHEN t.kind = 'OPENING' THEN 'FUNDING'
         WHEN t.kind IN ('BET', 'REFUND') THEN 'STAKES'
         WHEN t.kind = 'WIN' THEN 'PAYOUTS'
         WHEN r.kind IN ('BET', 'REFUND') THEN 'STAKES'
         WHEN r.kind = 'WIN' THEN 'PAYOUTS'
       END,
       CASE e.direction WHEN 'CREDIT' THEN 'DEBIT' ELSE 'CREDIT' END,
       e.amount, e.currency, e.created_at
  FROM wallet_ledger_entries e
  JOIN wager_transactions t ON t.id = e.transaction_id
  LEFT JOIN wager_transactions r ON r.id = t.reference_transaction_id;`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP TRIGGER wallet_ledger_entries_has_counterpart ON wallet_ledger_entries;');
    this.addSql('DROP FUNCTION wallet_ledger_entries_require_counterpart();');
    this.addSql('DROP TABLE system_ledger_entries;');
    this.addSql('DROP FUNCTION system_ledger_entries_mirror_wallet_entry();');
    this.addSql('DROP FUNCTION system_ledger_entries_append_only();');
  }
}
