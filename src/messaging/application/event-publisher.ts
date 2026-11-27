import type { OutboxMessage } from '../domain/outbox-message.ts';

export interface PublishResult {
  /** Ids of the outbox messages the broker accepted. */
  readonly published: ReadonlySet<string>;
  /** Id to broker error code, for the messages it refused one by one. */
  readonly failed: ReadonlyMap<string, string>;
}

/** Sends integration events; the outbox message id is the deduplication key. */
export interface EventPublisher {
  /** Throws when the call as a whole failed; then none of the messages counts as published. */
  publish(messages: readonly OutboxMessage[]): Promise<PublishResult>;
}
