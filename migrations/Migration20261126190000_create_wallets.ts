import { Migration } from '@mikro-orm/migrations';

export class Migration20261126190000_create_wallets extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE TABLE wallets (
  id          uuid           NOT NULL,
  player_id   varchar(100)   NOT NULL,
  currency    varchar(3)     NOT NULL,
  balance     numeric(19,2)  NOT NULL,
  version     integer        NOT NULL,
  created_at  timestamptz(3) NOT NULL,
  updated_at  timestamptz(3) NOT NULL,
  CONSTRAINT wallets_pkey PRIMARY KEY (id),
  CONSTRAINT wallets_player_currency_key UNIQUE (player_id, currency),
  CONSTRAINT wallets_player_id_not_blank CHECK (player_id ~ '[^[:space:]]'),
  CONSTRAINT wallets_currency_format CHECK (currency ~ '^[A-Z]{3}$'),
  CONSTRAINT wallets_balance_non_negative CHECK (balance >= 0 AND balance <> 'NaN'),
  CONSTRAINT wallets_version_positive CHECK (version >= 1)
);`);

    this.addSql(`CREATE FUNCTION wallets_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'wallets are never deleted'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallets_no_delete', TABLE = 'wallets';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.version <> 1 THEN
      RAISE EXCEPTION 'a wallet starts at version 1'
        USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallets_version_starts_at_one', TABLE = 'wallets';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.player_id, NEW.currency, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.player_id, OLD.currency, OLD.created_at) THEN
    RAISE EXCEPTION 'wallet identity columns never change'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallets_identity_immutable', TABLE = 'wallets';
  END IF;
  IF (NEW.balance <> OLD.balance AND NEW.version <> OLD.version + 1)
     OR (NEW.balance = OLD.balance AND NEW.version <> OLD.version) THEN
    RAISE EXCEPTION 'wallet version moves by one exactly when the balance changes'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'wallets_version_follows_balance', TABLE = 'wallets';
  END IF;
  RETURN NEW;
END $$;`);

    this.addSql(`CREATE TRIGGER wallets_guard
  BEFORE INSERT OR UPDATE OR DELETE ON wallets
  FOR EACH ROW EXECUTE FUNCTION wallets_guard();`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP TABLE wallets;');
    this.addSql('DROP FUNCTION wallets_guard();');
  }
}
