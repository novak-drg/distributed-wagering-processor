import type { ApplicationLogger } from '../../shared/application-logger.ts';
import type { Clock } from '../../shared/clock.ts';
import type { Metrics } from '../../shared/metrics.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import type { OutboxMessage } from '../domain/outbox-message.ts';
import type { OutboxRepository } from '../domain/outbox-repository.ts';
import type { EventPublisher } from './event-publisher.ts';

export interface OutboxPublishReport {
  readonly claimed: number;
  readonly published: number;
  readonly failed: number;
}

/** Entries one SendMessageBatch takes. */
const MAX_BATCH_SIZE = 10;

/** Code of a message the publisher answered for neither as published nor as failed. */
const MISSING_RESULT = 'MISSING_RESULT';

/** Code of a failure without a usable code or name. */
const UNKNOWN_ERROR = 'UNKNOWN_ERROR';

// A failure code is a short token; it ends up in a metric label and a log field.
const FAILURE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

const NOTHING_CLAIMED: OutboxPublishReport = { claimed: 0, published: 0, failed: 0 };

interface FailedMessage {
  readonly message: OutboxMessage;
  readonly reason: string;
}

/** What one pass wrote, recorded in metrics and logs only once its transaction committed. */
interface PassOutcome {
  readonly at: Date;
  readonly published: readonly OutboxMessage[];
  readonly failed: readonly FailedMessage[];
}

function asFailureCode(candidate: unknown): string | undefined {
  return typeof candidate === 'string' && FAILURE_CODE.test(candidate) ? candidate : undefined;
}

/** `value[key]` when it is text, so a log field never carries an object of the payload. */
function textOf(value: unknown, key: string): string | undefined {
  const field = typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined;
  return typeof field === 'string' ? field : undefined;
}

/**
 * The ids of an event that a log line may carry: its correlationId, and the walletId and
 * providerId of its data. Nothing else of the payload: no player, amount or balance.
 */
function identityOf(message: OutboxMessage): Record<string, string> {
  const { payload } = message;
  const fields: Record<string, string> = {};
  const found = {
    correlationId: textOf(payload, 'correlationId'),
    walletId: textOf(payload.data, 'walletId'),
    providerId: textOf(payload.data, 'providerId'),
  };
  for (const [name, value] of Object.entries(found)) {
    if (value !== undefined) {
      fields[name] = value;
    }
  }
  return fields;
}

/** The code of a call that failed as a whole: its code when it is a token, else its name. */
function failureCodeOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return UNKNOWN_ERROR;
  }
  return asFailureCode(Reflect.get(error, 'code')) ?? asFailureCode(error.name) ?? UNKNOWN_ERROR;
}

/**
 * One pass claims due outbox rows, publishes them and records the result, in one SQL transaction.
 * The claimed rows stay locked (FOR UPDATE SKIP LOCKED) while they are published, so concurrent
 * publishers take disjoint rows, and a publisher that dies before its commit releases them still
 * unpublished. A failed publish is retried with backoff and never given up: giving up would lose a
 * confirmed event.
 */
export class OutboxPublisher {
  /** @param batchSize 1 to 10, the size of one SendMessageBatch; anything else is a RangeError. */
  constructor(
    private readonly runner: TransactionRunner,
    private readonly outbox: OutboxRepository,
    private readonly publisher: EventPublisher,
    private readonly clock: Clock,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
    private readonly batchSize: number,
  ) {
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > MAX_BATCH_SIZE) {
      throw new RangeError('batchSize must be an integer from 1 to 10');
    }
  }

  async publishDue(): Promise<OutboxPublishReport> {
    const startedAt = performance.now();
    const pass = await this.runner.run(() => this.publishClaimed());
    if (pass === undefined) {
      return NOTHING_CLAIMED;
    }
    const report: OutboxPublishReport = {
      claimed: pass.published.length + pass.failed.length,
      published: pass.published.length,
      failed: pass.failed.length,
    };
    this.record(pass, report, performance.now() - startedAt);
    return report;
  }

  /** Inside the transaction: claim, publish with the rows still locked, mark the rows at once. */
  private async publishClaimed(): Promise<PassOutcome | undefined> {
    const due = await this.outbox.claimDue(this.clock.now(), this.batchSize);
    if (due.length === 0) {
      return undefined;
    }
    const failureOf = await this.publish(due);
    const at = this.clock.now();
    const published: OutboxMessage[] = [];
    const failed: FailedMessage[] = [];
    for (const message of due) {
      const reason = failureOf(message.id);
      if (reason === undefined) {
        message.markPublished(at);
        published.push(message);
      } else {
        message.scheduleRetry(at);
        failed.push({ message, reason });
      }
    }
    await this.outbox.updateAll(due);
    return { at, published, failed };
  }

  /** The failure code of each message, undefined for a published one. */
  private async publish(
    due: readonly OutboxMessage[],
  ): Promise<(id: string) => string | undefined> {
    try {
      const { published, failed } = await this.publisher.publish(due);
      return (id) => {
        // A failure wins over a success: publishing again is harmless, losing an event is not.
        if (failed.has(id)) {
          return asFailureCode(failed.get(id)) ?? UNKNOWN_ERROR;
        }
        return published.has(id) ? undefined : MISSING_RESULT;
      };
    } catch (error) {
      // None of the messages counts as published; the error itself is not logged here.
      const reason = failureCodeOf(error);
      return () => reason;
    }
  }

  private record(pass: PassOutcome, report: OutboxPublishReport, durationMs: number): void {
    for (const message of pass.published) {
      this.metrics.increment('outbox_events_published_total', { event_type: message.eventType });
      // Another instance's clock may be ahead of this one's: a lag is never below 0.
      this.metrics.observe(
        'outbox_publish_lag_seconds',
        Math.max(0, (pass.at.getTime() - message.occurredAt.getTime()) / 1000),
      );
    }
    for (const { message, reason } of pass.failed) {
      this.metrics.increment('outbox_publish_retries_total', { reason });
      this.logger.warn(
        {
          eventId: message.id,
          eventType: message.eventType,
          aggregateId: message.aggregateId,
          ...identityOf(message),
          attempts: message.attempts,
          nextAttemptAt: message.nextAttemptAt?.toISOString(),
          reason,
        },
        'outbox event publish failed',
      );
    }
    this.logger.debug({ ...report, durationMs }, 'outbox batch published');
  }
}
