import { Migration } from '@mikro-orm/migrations';

export class Migration20261126190200_create_wallet_ledger_entries extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE TABLE wallet_ledger_entries (
  id             uuid           NOT NULL,
  wallet_id      uuid           NOT NULL,
  transaction_id uuid           NOT NULL,
  direction      varchar(6)     NOT NULL,
  amount         numeric(19,2)  NOT NULL,
  currency       varchar(3)     NOT NULL,
  balance_before numeric(19,2)  NOT NULL,
  balance_after  numeric(19,2)  NOT NULL,
  wallet_version integer        NOT NULL,
  created_at     timestamptz(3) NOT NULL,
  CONSTRAINT wallet_ledger_entries_pkey PRIMARY KEY (id),
  CONSTRAINT wallet_ledger_entries_wallet_version_key UNIQUE (wallet_id, wallet_version),
  CONSTRAINT wallet_ledger_entries_transaction_wallet_key UNIQUE (transaction_id, wallet_id),
  CONSTRAINT wallet_ledger_entries_wallet_fkey FOREIGN KEY (wallet_id) REFERENCES wallets (id) ON DELETE RESTRICT,
  CONSTRAINT wallet_ledger_entries_transaction_fkey FOREIGN KEY (transaction_id)
    REFERENCES wager_transactions (id) ON DELETE RESTRICT,
  CONSTRAINT wallet_ledger_entries_direction_valid CHECK (direction IN ('DEBIT', 'CREDIT')),
  CONSTRAINT wallet_ledger_entries_amount_positive CHECK (amount > 0 AND amount <> 'NaN'),
  CONSTRAINT wallet_ledger_entries_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT wallet_ledger_entries_balances_non_negative CHECK (
    balance_before >= 0 AND balance_before <> 'NaN' AND balance_after >= 0 AND balance_after <> 'NaN'
  ),
  CONSTRAINT wallet_ledger_entries_arithmetic CHECK (
    balance_after = balance_before + CASE direction WHEN 'CREDIT' THEN amount ELSE -amount END
  ),
  CONSTRAINT wallet_ledger_entries_wallet_version_positive CHECK (wallet_version >= 1)
);`);

    this.addSql(`CREATE FUNCTION wallet_ledger_entries_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'wallet_ledger_entries is append-only'
    USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_append_only', TABLE = 'wallet_ledger_entries';
END $$;`);

    this.addSql(`CREATE TRIGGER wallet_ledger_entries_no_update_delete
  BEFORE UPDATE OR DELETE ON wallet_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_append_only();`);

    this.addSql(`CREATE TRIGGER wallet_ledger_entries_no_truncate
  BEFORE TRUNCATE ON wallet_ledger_entries
  FOR EACH STATEMENT EXECUTE FUNCTION wallet_ledger_entries_append_only();`);

    this.addSql(`CREATE FUNCTION wallet_ledger_entries_match_sources() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  w wallets%ROWTYPE;
  t wager_transactions%ROWTYPE;
  previous_balance numeric(19,2);
  reference_kind text;
  expected_direction text;
BEGIN
  SELECT * INTO w FROM wallets WHERE id = NEW.wallet_id;
  IF NOT FOUND
     OR w.version <> NEW.wallet_version
     OR w.balance <> NEW.balance_after
     OR w.currency <> NEW.currency THEN
    RAISE EXCEPTION 'ledger entry does not match the current wallet state'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_matches_wallet', TABLE = 'wallet_ledger_entries';
  END IF;

  SELECT balance_after INTO previous_balance FROM wallet_ledger_entries
   WHERE wallet_id = NEW.wallet_id AND wallet_version = NEW.wallet_version - 1;
  IF FOUND THEN
    IF NEW.balance_before <> previous_balance THEN
      RAISE EXCEPTION 'ledger entry does not continue the previous entry'
        USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_continues_previous_entry', TABLE = 'wallet_ledger_entries';
    END IF;
  ELSIF NEW.balance_before <> 0 OR NEW.wallet_version > 2 THEN
    RAISE EXCEPTION 'ledger entry does not continue the previous entry'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_continues_previous_entry', TABLE = 'wallet_ledger_entries';
  END IF;

  SELECT * INTO t FROM wager_transactions WHERE id = NEW.transaction_id;
  IF NOT FOUND
     OR t.wallet_id <> NEW.wallet_id
     OR t.status <> 'PROCESSED'
     OR t.amount <> NEW.amount
     OR t.currency <> NEW.currency THEN
    RAISE EXCEPTION 'ledger entry does not match a processed transaction of the same wallet'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_matches_transaction', TABLE = 'wallet_ledger_entries';
  END IF;

  IF (t.kind = 'OPENING') <> (NEW.wallet_version = 1) THEN
    RAISE EXCEPTION 'the opening entry is the entry of wallet version 1'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_opening_is_first_entry', TABLE = 'wallet_ledger_entries';
  END IF;

  IF t.kind = 'ROLLBACK' THEN
    SELECT kind INTO reference_kind FROM wager_transactions WHERE id = t.reference_transaction_id;
  END IF;
  expected_direction := CASE
    WHEN t.kind = 'BET' THEN 'DEBIT'
    WHEN t.kind IN ('OPENING', 'WIN', 'REFUND') THEN 'CREDIT'
    WHEN t.kind = 'ROLLBACK' AND reference_kind = 'BET' THEN 'CREDIT'
    WHEN t.kind = 'ROLLBACK' AND reference_kind IN ('WIN', 'REFUND') THEN 'DEBIT'
    ELSE NULL
  END;
  IF expected_direction IS DISTINCT FROM NEW.direction THEN
    RAISE EXCEPTION 'ledger entry direction does not match the transaction kind'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallet_ledger_entries_direction_matches_kind', TABLE = 'wallet_ledger_entries';
  END IF;
  RETURN NEW;
END $$;`);

    this.addSql(`CREATE TRIGGER wallet_ledger_entries_match_sources
  BEFORE INSERT ON wallet_ledger_entries
  FOR EACH ROW EXECUTE FUNCTION wallet_ledger_entries_match_sources();`);

    this.addSql(`CREATE FUNCTION wallets_require_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM wallet_ledger_entries e
    WHERE e.wallet_id = NEW.id AND e.wallet_version = NEW.version AND e.balance_after = NEW.balance
  ) THEN
    RAISE EXCEPTION 'wallet balance changed without a matching ledger entry'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallets_balance_has_ledger_entry', TABLE = 'wallets';
  END IF;
  RETURN NULL;
END $$;`);

    this.addSql(`CREATE CONSTRAINT TRIGGER wallets_balance_has_ledger_entry_on_insert
  AFTER INSERT ON wallets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.balance > 0)
  EXECUTE FUNCTION wallets_require_ledger_entry();`);

    this.addSql(`CREATE CONSTRAINT TRIGGER wallets_balance_has_ledger_entry_on_update
  AFTER UPDATE ON wallets
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (OLD.balance IS DISTINCT FROM NEW.balance)
  EXECUTE FUNCTION wallets_require_ledger_entry();`);

    this.addSql(`CREATE FUNCTION wager_transactions_require_ledger_entry() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM wallet_ledger_entries e WHERE e.transaction_id = NEW.id) THEN
    RAISE EXCEPTION 'a processed transaction that moves the balance needs its ledger entry'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wager_transactions_processed_has_ledger_entry', TABLE = 'wager_transactions';
  END IF;
  RETURN NULL;
END $$;`);

    this.addSql(`CREATE CONSTRAINT TRIGGER wager_transactions_processed_has_ledger_entry_on_insert
  AFTER INSERT ON wager_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status = 'PROCESSED' AND NEW.kind <> 'LOSS')
  EXECUTE FUNCTION wager_transactions_require_ledger_entry();`);

    this.addSql(`CREATE CONSTRAINT TRIGGER wager_transactions_processed_has_ledger_entry_on_update
  AFTER UPDATE ON wager_transactions
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.status = 'PROCESSED' AND OLD.status <> 'PROCESSED' AND NEW.kind <> 'LOSS')
  EXECUTE FUNCTION wager_transactions_require_ledger_entry();`);
  }

  override async down(): Promise<void> {
    this.addSql(
      'DROP TRIGGER wager_transactions_processed_has_ledger_entry_on_update ON wager_transactions;',
    );
    this.addSql(
      'DROP TRIGGER wager_transactions_processed_has_ledger_entry_on_insert ON wager_transactions;',
    );
    this.addSql('DROP FUNCTION wager_transactions_require_ledger_entry();');
    this.addSql('DROP TRIGGER wallets_balance_has_ledger_entry_on_update ON wallets;');
    this.addSql('DROP TRIGGER wallets_balance_has_ledger_entry_on_insert ON wallets;');
    this.addSql('DROP FUNCTION wallets_require_ledger_entry();');
    this.addSql('DROP TABLE wallet_ledger_entries;');
    this.addSql('DROP FUNCTION wallet_ledger_entries_match_sources();');
    this.addSql('DROP FUNCTION wallet_ledger_entries_append_only();');
  }
}
