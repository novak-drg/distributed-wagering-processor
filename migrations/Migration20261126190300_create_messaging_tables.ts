import { Migration } from '@mikro-orm/migrations';

export class Migration20261126190300_create_messaging_tables extends Migration {
  override async up(): Promise<void> {
    this.addSql(`CREATE TABLE inbox_messages (
  consumer_name varchar(100)   NOT NULL,
  message_id    varchar(255)   NOT NULL,
  payload_hash  varchar(64)    NOT NULL,
  received_at   timestamptz(3) NOT NULL,
  processed_at  timestamptz(3),
  CONSTRAINT inbox_messages_pkey PRIMARY KEY (consumer_name, message_id),
  CONSTRAINT inbox_messages_identifiers_not_blank CHECK (
    consumer_name ~ '[^[:space:]]' AND message_id ~ '[^[:space:]]' AND payload_hash ~ '[^[:space:]]'
  )
);`);

    this.addSql(`CREATE TABLE outbox_messages (
  id              uuid           NOT NULL,
  aggregate_id    uuid           NOT NULL,
  event_type      varchar(100)   NOT NULL,
  payload         jsonb          NOT NULL,
  occurred_at     timestamptz(3) NOT NULL,
  attempts        integer        NOT NULL,
  next_attempt_at timestamptz(3),
  published_at    timestamptz(3),
  CONSTRAINT outbox_messages_pkey PRIMARY KEY (id),
  CONSTRAINT outbox_messages_event_type_not_blank CHECK (event_type ~ '[^[:space:]]'),
  CONSTRAINT outbox_messages_payload_is_object CHECK (jsonb_typeof(payload) = 'object'),
  CONSTRAINT outbox_messages_attempts_non_negative CHECK (attempts >= 0),
  CONSTRAINT outbox_messages_published_has_no_retry CHECK (published_at IS NULL OR next_attempt_at IS NULL)
);`);

    // Publishers scan only what is still pending; published rows leave the index.
    this.addSql(`CREATE INDEX outbox_messages_pending_idx
  ON outbox_messages (occurred_at, id)
  WHERE published_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql('DROP TABLE outbox_messages;');
    this.addSql('DROP TABLE inbox_messages;');
  }
}
