import { exponentialBackoffMs } from '../../shared/backoff.ts';
import { InvalidMessageStateError } from '../../shared/errors.ts';
import type { IntegrationEvent } from '../../shared/integration-event.ts';

export interface OutboxMessageState {
  id: string;
  aggregateId: string;
  eventType: string;
  payload: Readonly<Record<string, unknown>>;
  occurredAt: Date;
  attempts: number;
  nextAttemptAt?: Date;
  publishedAt?: Date;
}

export class OutboxMessage {
  private readonly _occurredAt: Date;
  private _nextAttemptAt: Date | undefined;
  private _publishedAt: Date | undefined;

  private constructor(
    public readonly id: string,
    public readonly aggregateId: string,
    public readonly eventType: string,
    public readonly payload: Readonly<Record<string, unknown>>,
    occurredAt: Date,
    private _attempts: number,
    nextAttemptAt?: Date,
    publishedAt?: Date,
  ) {
    // Date is mutable: keep private copies so nobody outside can change this message through one.
    this._occurredAt = new Date(occurredAt);
    this._nextAttemptAt = nextAttemptAt === undefined ? undefined : new Date(nextAttemptAt);
    this._publishedAt = publishedAt === undefined ? undefined : new Date(publishedAt);
  }

  /** One outbox row per event: the event id doubles as the consumer's deduplication key. */
  static enqueue(event: IntegrationEvent<unknown>): OutboxMessage {
    return new OutboxMessage(
      event.eventId,
      event.aggregateId,
      event.eventType,
      // A deep JSON snapshot: later changes to the event or its data cannot alter what is published.
      JSON.parse(JSON.stringify(event.toJSON())),
      event.occurredAt,
      0,
    );
  }

  /** Rebuilds persisted state as is; nothing is validated. */
  static rehydrate(state: OutboxMessageState): OutboxMessage {
    return new OutboxMessage(
      state.id,
      state.aggregateId,
      state.eventType,
      state.payload,
      state.occurredAt,
      state.attempts,
      state.nextAttemptAt,
      state.publishedAt,
    );
  }

  get occurredAt(): Date {
    return new Date(this._occurredAt);
  }

  get attempts(): number {
    return this._attempts;
  }

  get nextAttemptAt(): Date | undefined {
    return this._nextAttemptAt === undefined ? undefined : new Date(this._nextAttemptAt);
  }

  get publishedAt(): Date | undefined {
    return this._publishedAt === undefined ? undefined : new Date(this._publishedAt);
  }

  isPending(): boolean {
    return this._publishedAt === undefined;
  }

  isDue(now: Date): boolean {
    return this.isPending() && (this._nextAttemptAt === undefined || this._nextAttemptAt <= now);
  }

  markPublished(at: Date): void {
    this.assertPending();
    this._publishedAt = new Date(at);
    this._nextAttemptAt = undefined;
  }

  /** Counts a failed publish and schedules the next one with exponential backoff. */
  scheduleRetry(now: Date): void {
    this.assertPending();
    this._attempts += 1;
    this._nextAttemptAt = new Date(now.getTime() + exponentialBackoffMs(this._attempts));
  }

  private assertPending(): void {
    if (!this.isPending()) {
      throw new InvalidMessageStateError('outbox message is already published');
    }
  }
}
