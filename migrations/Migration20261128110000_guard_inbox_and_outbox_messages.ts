import { Migration } from '@mikro-orm/migrations';

// An inbox row changes once, when it is marked processed; an outbox row changes only while it is
// pending, in its delivery columns. Neither is ever deleted. The repositories already write only
// that way (each UPDATE is guarded by processed_at or published_at IS NULL); the triggers hold raw
// SQL to the same rules.
export class Migration20261128110000_guard_inbox_and_outbox_messages extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE FUNCTION inbox_messages_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'inbox messages are never deleted'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'inbox_messages_no_delete', TABLE = 'inbox_messages';
  END IF;
  IF OLD.processed_at IS NOT NULL THEN
    RAISE EXCEPTION 'a processed inbox message never changes'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'inbox_messages_processed_immutable', TABLE = 'inbox_messages';
  END IF;
  IF (NEW.consumer_name, NEW.message_id, NEW.payload_hash, NEW.received_at)
     IS DISTINCT FROM
     (OLD.consumer_name, OLD.message_id, OLD.payload_hash, OLD.received_at) THEN
    RAISE EXCEPTION 'inbox message identity columns never change'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'inbox_messages_identity_immutable', TABLE = 'inbox_messages';
  END IF;
  RETURN NEW;
END $$;`);
    this.addSql(`CREATE TRIGGER inbox_messages_guard
  BEFORE UPDATE OR DELETE ON inbox_messages
  FOR EACH ROW EXECUTE FUNCTION inbox_messages_guard();`);
    this.addSql(`CREATE TRIGGER inbox_messages_no_truncate
  BEFORE TRUNCATE ON inbox_messages
  FOR EACH STATEMENT EXECUTE FUNCTION inbox_messages_guard();`);

    // attempts, next_attempt_at and published_at move while the event is pending; once published,
    // nothing moves, so an event never goes back to pending or gets another publication time.
    this.addSql(`CREATE FUNCTION outbox_messages_guard() RETURNS trigger LANGUAGE plpgsql
  SET search_path = public, pg_temp AS $$
BEGIN
  IF TG_OP IN ('DELETE', 'TRUNCATE') THEN
    RAISE EXCEPTION 'outbox messages are never deleted'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'outbox_messages_no_delete', TABLE = 'outbox_messages';
  END IF;
  IF OLD.published_at IS NOT NULL THEN
    RAISE EXCEPTION 'a published outbox message never changes'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'outbox_messages_published_immutable', TABLE = 'outbox_messages';
  END IF;
  IF (NEW.id, NEW.aggregate_id, NEW.event_type, NEW.payload, NEW.occurred_at)
     IS DISTINCT FROM
     (OLD.id, OLD.aggregate_id, OLD.event_type, OLD.payload, OLD.occurred_at) THEN
    RAISE EXCEPTION 'outbox message event columns never change'
      USING ERRCODE = 'integrity_constraint_violation', CONSTRAINT = 'outbox_messages_event_immutable', TABLE = 'outbox_messages';
  END IF;
  RETURN NEW;
END $$;`);
    this.addSql(`CREATE TRIGGER outbox_messages_guard
  BEFORE UPDATE OR DELETE ON outbox_messages
  FOR EACH ROW EXECUTE FUNCTION outbox_messages_guard();`);
    this.addSql(`CREATE TRIGGER outbox_messages_no_truncate
  BEFORE TRUNCATE ON outbox_messages
  FOR EACH STATEMENT EXECUTE FUNCTION outbox_messages_guard();`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP TRIGGER outbox_messages_no_truncate ON outbox_messages;');
    this.addSql('DROP TRIGGER outbox_messages_guard ON outbox_messages;');
    this.addSql('DROP FUNCTION outbox_messages_guard();');
    this.addSql('DROP TRIGGER inbox_messages_no_truncate ON inbox_messages;');
    this.addSql('DROP TRIGGER inbox_messages_guard ON inbox_messages;');
    this.addSql('DROP FUNCTION inbox_messages_guard();');
  }
}
