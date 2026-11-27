import { Migration } from '@mikro-orm/migrations';

export class Migration20261126190100_create_wager_transactions extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE TABLE wager_transactions (
  id                                uuid           NOT NULL,
  provider_id                       varchar(100)   NOT NULL,
  external_transaction_id           varchar(100)   NOT NULL,
  idempotency_key                   varchar(255)   NOT NULL,
  payload_hash                      varchar(64)    NOT NULL,
  wallet_id                         uuid           NOT NULL,
  player_id                         varchar(100)   NOT NULL,
  round_id                          varchar(100)   NOT NULL,
  game_id                           varchar(100)   NOT NULL,
  kind                              varchar(20)    NOT NULL,
  amount                            numeric(19,2)  NOT NULL,
  currency                          varchar(3)     NOT NULL,
  reference_external_transaction_id varchar(100),
  status                            varchar(20)    NOT NULL,
  reference_transaction_id          uuid,
  failure_code                      varchar(50),
  observed_balance_amount           numeric(19,2),
  observed_balance_currency         varchar(3),
  attempts                          integer        NOT NULL,
  next_attempt_at                   timestamptz(3),
  created_at                        timestamptz(3) NOT NULL,
  processed_at                      timestamptz(3),
  CONSTRAINT wager_transactions_pkey PRIMARY KEY (id),
  CONSTRAINT wager_transactions_provider_external_key UNIQUE (provider_id, external_transaction_id),
  CONSTRAINT wager_transactions_idempotency_key_key UNIQUE (idempotency_key),
  CONSTRAINT wager_transactions_wallet_fkey FOREIGN KEY (wallet_id) REFERENCES wallets (id) ON DELETE RESTRICT,
  CONSTRAINT wager_transactions_reference_fkey FOREIGN KEY (reference_transaction_id)
    REFERENCES wager_transactions (id) ON DELETE RESTRICT,
  CONSTRAINT wager_transactions_identifiers_not_blank CHECK (
    provider_id ~ '[^[:space:]]' AND external_transaction_id ~ '[^[:space:]]'
    AND idempotency_key ~ '[^[:space:]]' AND player_id ~ '[^[:space:]]'
    AND round_id ~ '[^[:space:]]' AND game_id ~ '[^[:space:]]'
    AND (reference_external_transaction_id IS NULL OR reference_external_transaction_id ~ '[^[:space:]]')
  ),
  CONSTRAINT wager_transactions_payload_hash_format CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT wager_transactions_kind_valid CHECK (kind IN ('OPENING', 'BET', 'WIN', 'LOSS', 'REFUND', 'ROLLBACK')),
  CONSTRAINT wager_transactions_status_valid CHECK (
    status IN ('PENDING', 'PENDING_REFERENCE', 'PROCESSED', 'REJECTED', 'FAILED')
  ),
  CONSTRAINT wager_transactions_amount_positive CHECK (amount > 0 AND amount <> 'NaN'),
  CONSTRAINT wager_transactions_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT wager_transactions_attempts_non_negative CHECK (attempts >= 0),
  CONSTRAINT wager_transactions_reference_by_kind CHECK (
    (kind NOT IN ('REFUND', 'ROLLBACK') OR reference_external_transaction_id IS NOT NULL)
    AND (kind NOT IN ('OPENING', 'BET') OR reference_external_transaction_id IS NULL)
  ),
  CONSTRAINT wager_transactions_internal_provider_is_opening CHECK ((kind = 'OPENING') = (provider_id = 'internal')),
  CONSTRAINT wager_transactions_opening_is_processed CHECK (kind <> 'OPENING' OR status = 'PROCESSED'),
  CONSTRAINT wager_transactions_processed_at_matches_status CHECK (
    (status IN ('PROCESSED', 'REJECTED', 'FAILED')) = (processed_at IS NOT NULL)
  ),
  CONSTRAINT wager_transactions_failure_code_matches_status CHECK (
    (status IN ('REJECTED', 'FAILED')) = (failure_code IS NOT NULL)
    AND (status = 'FAILED') = (failure_code IS NOT DISTINCT FROM 'INFRASTRUCTURE_FAILURE')
  ),
  CONSTRAINT wager_transactions_failure_code_format CHECK (failure_code ~ '^[A-Z][A-Z_]*$'),
  CONSTRAINT wager_transactions_next_attempt_matches_status CHECK (
    (status = 'PENDING_REFERENCE') = (next_attempt_at IS NOT NULL)
  ),
  CONSTRAINT wager_transactions_pending_reference_has_reference CHECK (
    status <> 'PENDING_REFERENCE' OR reference_external_transaction_id IS NOT NULL
  ),
  CONSTRAINT wager_transactions_reference_link_matches_status CHECK (
    CASE WHEN status = 'PROCESSED'
      THEN (reference_transaction_id IS NULL) = (reference_external_transaction_id IS NULL)
      ELSE reference_transaction_id IS NULL
    END
  ),
  CONSTRAINT wager_transactions_no_self_reference CHECK (reference_transaction_id <> id),
  CONSTRAINT wager_transactions_observed_balance_pair CHECK (
    (observed_balance_amount IS NULL) = (observed_balance_currency IS NULL)
  ),
  CONSTRAINT wager_transactions_observed_balance_non_negative CHECK (
    observed_balance_amount >= 0 AND observed_balance_amount <> 'NaN'
  ),
  CONSTRAINT wager_transactions_observed_balance_currency_format CHECK (observed_balance_currency ~ '^[A-Z]{3}$'),
  CONSTRAINT wager_transactions_observed_balance_matches_status CHECK (
    CASE status
      WHEN 'PROCESSED' THEN observed_balance_amount IS NOT NULL AND observed_balance_currency = currency
      WHEN 'REJECTED' THEN true
      ELSE observed_balance_amount IS NULL
    END
  )
);`);

    // A transaction is reversed once at most: one PROCESSED REFUND or ROLLBACK per reference.
    this.addSql(`CREATE UNIQUE INDEX wager_transactions_single_reversal_key
  ON wager_transactions (reference_transaction_id)
  WHERE kind IN ('REFUND', 'ROLLBACK') AND status = 'PROCESSED';`);

    // One opening credit per wallet.
    this.addSql(`CREATE UNIQUE INDEX wager_transactions_opening_wallet_key
  ON wager_transactions (wallet_id)
  WHERE kind = 'OPENING';`);

    // The reference retry worker reads only what is due (section 7.1).
    this.addSql(`CREATE INDEX wager_transactions_due_reference_idx
  ON wager_transactions (next_attempt_at)
  WHERE status = 'PENDING_REFERENCE';`);

    this.addSql(`CREATE FUNCTION wager_transactions_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'wager transactions are never deleted'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wager_transactions_no_delete', TABLE = 'wager_transactions';
  END IF;
  IF OLD.status IN ('PROCESSED', 'REJECTED', 'FAILED') THEN
    RAISE EXCEPTION 'a terminal wager transaction never changes'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wager_transactions_terminal_immutable', TABLE = 'wager_transactions';
  END IF;
  IF (NEW.id, NEW.provider_id, NEW.external_transaction_id, NEW.idempotency_key, NEW.payload_hash,
      NEW.wallet_id, NEW.player_id, NEW.round_id, NEW.game_id, NEW.kind, NEW.amount, NEW.currency,
      NEW.reference_external_transaction_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.provider_id, OLD.external_transaction_id, OLD.idempotency_key, OLD.payload_hash,
      OLD.wallet_id, OLD.player_id, OLD.round_id, OLD.game_id, OLD.kind, OLD.amount, OLD.currency,
      OLD.reference_external_transaction_id, OLD.created_at) THEN
    RAISE EXCEPTION 'wager transaction identity columns never change'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wager_transactions_identity_immutable', TABLE = 'wager_transactions';
  END IF;
  IF NEW.status = 'PENDING' AND OLD.status <> 'PENDING' THEN
    RAISE EXCEPTION 'a wager transaction never goes back to PENDING'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wager_transactions_valid_transition', TABLE = 'wager_transactions';
  END IF;
  RETURN NEW;
END $$;`);

    this.addSql(`CREATE TRIGGER wager_transactions_guard
  BEFORE UPDATE OR DELETE ON wager_transactions
  FOR EACH ROW EXECUTE FUNCTION wager_transactions_guard();`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP TABLE wager_transactions;');
    this.addSql('DROP FUNCTION wager_transactions_guard();');
  }
}
