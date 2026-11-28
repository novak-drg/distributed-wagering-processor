import { randomUUID } from 'node:crypto';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  type Message,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import {
  type Context,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  trace,
} from '@opentelemetry/api';
import { runWithCorrelationId } from '../../observability/logging/request-context.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { exponentialBackoffMs } from '../../shared/backoff.ts';
import { isCorrelationId } from '../../shared/correlation-id.ts';
import { safeErrorFields } from '../../shared/error-fields.ts';
import type { Metrics } from '../../shared/metrics.ts';
import {
  boundedDetail,
  type Disposition,
  type QueueMessage,
  type QueueMessageHandler,
} from '../application/queue-message.ts';
import { deadLetterMessage } from './dead-letter.ts';
import type { QueueUrls } from './queue-urls.ts';
import { SQS_CALL_TIMEOUT_MS } from './sqs.client.ts';
import { errorTypeOf, TRACE_CONTEXT_ATTRIBUTE_NAMES, traceContextOf } from './sqs-tracing.ts';

/** Looked up on every use, so a registration made after this module loaded is the one used. */
const tracer = (): Tracer => trace.getTracer('wagering.sqs');

/**
 * A dependency every message needs, such as the database. A retry for one of its reasons says it
 * is down for every message, not that this message failed.
 */
export interface QueueDependency {
  /** Whether a RETRY with this reason means the dependency is down. */
  readonly isDown: (reason: string) => boolean;
  /** Resolves when the dependency answers; rejects while it is down. */
  readonly probe: () => Promise<unknown>;
}

export interface SqsQueueConsumerOptions {
  readonly queueName: string;
  readonly deadLetterQueueName: string;
  /** Receives after which a message that still asks for a retry goes to the dead-letter queue. */
  readonly maxReceiveCount: number;
  readonly waitTimeSeconds: number;
  /** Receive loops; each takes one message per receive and handles it before the next. */
  readonly receivers: number;
  readonly drainTimeoutMs: number;
  readonly maxFailureDelayMs: number;
  /** While it is down, no loop receives; without one, every retry counts as the message's own. */
  readonly dependency?: QueueDependency;
}

/** Worker name in the log lines. */
const WORKER = 'queue-consumer';
/** Group of a message that came without one (never on a FIFO queue). */
const UNKNOWN_GROUP = 'unknown-group';
const RETRIES_EXHAUSTED = 'RETRIES_EXHAUSTED';
/** The retry reason of a message whose copy could not be sent to the dead-letter queue. */
const DEAD_LETTER_SEND_FAILED = 'DEAD_LETTER_SEND_FAILED';
const MAX_RETRY_VISIBILITY_SECONDS = 300;
/** A receive may take its long poll plus this margin before it is aborted. */
const RECEIVE_DEADLINE_MARGIN_SECONDS = 5;
/**
 * After the drain timeout, how long the releases it starts may take. Then every queue call still
 * running is aborted and stop() resolves: what was not released comes back after its visibility
 * timeout.
 */
const RELEASE_GRACE_MS = 1_000;

/** Visibility of a retried message, in seconds: 1, 2, 4, ... capped at 300. */
export function retryVisibilitySeconds(receiveCount: number): number {
  return Math.min(
    Math.ceil(exponentialBackoffMs(receiveCount) / 1000),
    MAX_RETRY_VISIBILITY_SECONDS,
  );
}

type QueueOperation = 'DeleteMessage' | 'ChangeMessageVisibility' | 'SendMessage';

/** Receiving held while the dependency is down. */
interface Outage {
  readonly resumed: Promise<void>;
  readonly resume: () => void;
  /** Whether a loop already started probing the dependency. */
  probing: boolean;
}

interface Received {
  readonly message: QueueMessage;
  readonly receiptHandle: string;
  readonly groupId: string;
  /** The producer's trace context from the message attributes; the root context without one. */
  readonly traceContext: Context;
}

/** A message being handled, which the drain deadline may give up. */
interface Handling {
  readonly received: Received;
  abandoned: boolean;
  /** Marks the message given up and ends the wait for its handler. */
  readonly abandon: () => void;
  readonly givenUp: Promise<'GIVEN_UP'>;
}

/** ApproximateReceiveCount, or 1 when it is missing or not a positive integer. */
function receiveCountOf(value: string | undefined): number {
  const count = Number(value);
  return value !== undefined && Number.isSafeInteger(count) && count >= 1 ? count : 1;
}

/**
 * The correlationId attribute when it is safe; otherwise the broker's message id, which every
 * delivery of the message shares, so its handlings can be followed by one id.
 */
function correlationIdOf(attribute: string | undefined, brokerMessageId: string): string {
  if (isCorrelationId(attribute)) {
    return attribute;
  }
  return isCorrelationId(brokerMessageId) ? brokerMessageId : randomUUID();
}

function receivedFrom(message: Message): Received | undefined {
  const { MessageId, ReceiptHandle, Attributes, MessageAttributes } = message;
  // SQS always sends both; without a receipt handle the message can be neither deleted nor
  // released, and it comes back once its visibility timeout ends.
  if (MessageId === undefined || ReceiptHandle === undefined) {
    return undefined;
  }
  const groupId = Attributes?.MessageGroupId;
  return {
    message: {
      brokerMessageId: MessageId,
      body: message.Body ?? '',
      receiveCount: receiveCountOf(Attributes?.ApproximateReceiveCount),
      correlationId: correlationIdOf(MessageAttributes?.correlationId?.StringValue, MessageId),
    },
    receiptHandle: ReceiptHandle,
    groupId: groupId === undefined || groupId === '' ? UNKNOWN_GROUP : groupId,
    traceContext: traceContextOf(MessageAttributes),
  };
}

/** The outcome on the message's span: a retry or a dead letter is an error, a rejection is not. */
function recordDisposition(span: Span, disposition: Disposition): void {
  span.setAttributes({
    'app.disposition': disposition.action,
    'app.disposition_reason': disposition.reason,
  });
  if (disposition.action !== 'ACK') {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.setAttribute('error.type', disposition.reason);
  }
}

/** "REASON: detail", or the reason alone, cut to the detail limit. */
function reasonAndDetail(disposition: Exclude<Disposition, { readonly action: 'ACK' }>): string {
  return boundedDetail(
    disposition.detail === undefined
      ? disposition.reason
      : `${disposition.reason}: ${disposition.detail}`,
  );
}

/** What a dead letter whose send failed became: a retry that names the reason it was meant for. */
function deadLetterSendFailed(disposition: Disposition): Disposition {
  return {
    action: 'RETRY',
    reason: DEAD_LETTER_SEND_FAILED,
    ...(disposition.action === 'ACK' ? {} : { detail: reasonAndDetail(disposition) }),
    ...(disposition.messageId === undefined ? {} : { messageId: disposition.messageId }),
  };
}

function assertInteger(value: number, min: number, max: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
}

/**
 * Receives from one queue, hands each message to the handler inside its correlation context and
 * applies the disposition: delete, visibility backoff, or dead-letter queue then delete.
 *
 * `receivers` loops run side by side, each receiving one message and handling it before its next
 * receive. A FIFO queue hands out no other message of a group while one is in flight or backing
 * off, so each group stays in order across the loops, the message behind a retry is not received
 * until the retry is done, and the receive count of a message counts its own handlings (plus the
 * releases of a stop and the deliveries a crash left). A message that waits holds its loop only.
 *
 * A retry for a reason the dependency calls down holds every receive until a probe of the
 * dependency answers, so an outage does not use up the attempts of the messages still queued.
 */
export class SqsQueueConsumer {
  /** The running loops, until they have really ended. */
  private running: Promise<void> | undefined;
  private stopping = false;
  /** The stop in progress, shared by every caller of stop(). */
  private stopped: Promise<void> | undefined;
  /** End the pauses in progress early. */
  private readonly wakers = new Set<() => void>();
  /** Set while the dependency is down and no loop receives. */
  private outage: Outage | undefined;
  /** Aborts every delete, visibility change and send still running when stop() runs out of time. */
  private calls = new AbortController();
  private readonly handling = new Set<Handling>();
  /** The receives in progress, which a release during stop() waits for. */
  private readonly receiving = new Set<Promise<unknown>>();
  /** Messages given back without being handled once stop() was called. */
  private released = 0;
  /** Messages still being handled at the drain deadline. */
  private unfinished = 0;

  constructor(
    private readonly client: SQSClient,
    private readonly queues: QueueUrls,
    private readonly handler: QueueMessageHandler,
    private readonly metrics: Metrics,
    private readonly logger: ApplicationLogger,
    private readonly options: SqsQueueConsumerOptions,
  ) {
    assertInteger(options.receivers, 1, 10, 'receivers');
    assertInteger(options.waitTimeSeconds, 0, 20, 'waitTimeSeconds');
    assertInteger(options.maxReceiveCount, 1, Number.MAX_SAFE_INTEGER, 'maxReceiveCount');
    for (const value of [options.drainTimeoutMs, options.maxFailureDelayMs]) {
      if (!Number.isFinite(value) || value < 0) {
        throw new RangeError('consumer delays must be finite and not negative');
      }
    }
  }

  /** Starts receiving; calling it while it runs does nothing. */
  start(): void {
    if (this.running !== undefined) {
      return;
    }
    this.stopping = false;
    this.calls = new AbortController();
    this.released = 0;
    this.unfinished = 0;
    this.running = this.loops().finally(() => {
      this.running = undefined;
      this.stopped = undefined;
    });
  }

  /**
   * Stops every loop (and a hold on receiving), lets messages being handled finish until
   * drainTimeoutMs, releases the rest. A receive in progress is not aborted: what it brings is
   * released without being handled. The releases the drain timeout starts get a short grace; then
   * every queue call still running is aborted, so a hanging SQS cannot hold stop() past
   * drainTimeoutMs plus that grace.
   */
  stop(): Promise<void> {
    if (this.stopped !== undefined) {
      return this.stopped;
    }
    const running = this.running;
    if (running === undefined) {
      return Promise.resolve();
    }
    this.stopping = true;
    for (const wake of this.wakers) {
      wake();
    }
    const outage = this.outage;
    this.outage = undefined;
    outage?.resume();
    this.stopped = this.drain(running);
    return this.stopped;
  }

  private async drain(running: Promise<void>): Promise<void> {
    // True only when the loops, releases included, ended before the drain timeout.
    let finishedInTime = true;
    const deadline = setTimeout(() => {
      finishedInTime = false;
      for (const handling of this.handling) {
        handling.abandon();
      }
    }, this.options.drainTimeoutMs);
    const cutOff = setTimeout(
      () => this.calls.abort(),
      this.options.drainTimeoutMs + RELEASE_GRACE_MS,
    );
    try {
      await running;
    } finally {
      clearTimeout(deadline);
      clearTimeout(cutOff);
    }
    this.logger.info(
      {
        worker: WORKER,
        queue: this.options.queueName,
        finishedInTime,
        released: this.released,
        unfinished: this.unfinished,
      },
      'worker stopped',
    );
  }

  /** Ends once every loop has; a loop that failed does not end the others' wait early. */
  private async loops(): Promise<void> {
    await Promise.allSettled(Array.from({ length: this.options.receivers }, () => this.loop()));
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      if (this.outage !== undefined) {
        await this.waitForDependency(this.outage);
        continue;
      }
      try {
        await this.pass();
        failures = 0;
      } catch (error) {
        failures += 1;
        const retryInMs = Math.min(exponentialBackoffMs(failures), this.options.maxFailureDelayMs);
        this.logger.warn(
          {
            worker: WORKER,
            queue: this.options.queueName,
            consecutiveFailures: failures,
            retryInMs,
            ...safeErrorFields(error),
          },
          'worker pass failed',
        );
        if (!this.stopping) {
          await this.pause(retryInMs);
        }
      }
    }
  }

  /**
   * Started by the first loop that finds receiving held, from its own context: probes the
   * dependency with backoff until it answers, then lets every loop receive again.
   */
  private async waitForDependency(outage: Outage): Promise<void> {
    const { dependency } = this.options;
    if (!outage.probing && dependency !== undefined) {
      outage.probing = true;
      void this.probeUntilUp(dependency, outage);
    }
    await outage.resumed;
  }

  private async probeUntilUp(dependency: QueueDependency, outage: Outage): Promise<void> {
    const pausedAt = performance.now();
    let failedProbes = 0;
    try {
      while (this.outage === outage && !(await this.answers(dependency))) {
        failedProbes += 1;
        await this.pause(
          Math.min(exponentialBackoffMs(failedProbes), this.options.maxFailureDelayMs),
        );
      }
      // stop() clears the outage it ends.
      if (this.outage === outage) {
        this.logger.info(
          {
            worker: WORKER,
            queue: this.options.queueName,
            failedProbes,
            pausedMs: performance.now() - pausedAt,
          },
          'queue receiving resumed',
        );
      }
    } finally {
      // However the probing ended, no loop waits for this outage any more.
      if (this.outage === outage) {
        this.outage = undefined;
      }
      outage.resume();
    }
  }

  private async answers(dependency: QueueDependency): Promise<boolean> {
    try {
      await dependency.probe();
      return true;
    } catch {
      return false;
    }
  }

  /** Holds every receive after a retry whose reason says the dependency is down. */
  private holdReceivingIfDown(disposition: Disposition): void {
    const { dependency } = this.options;
    if (
      disposition.action !== 'RETRY' ||
      dependency === undefined ||
      !dependency.isDown(disposition.reason) ||
      this.stopping ||
      this.outage !== undefined
    ) {
      return;
    }
    let resume: () => void = () => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });
    this.outage = { resumed, resume, probing: false };
    this.logger.warn(
      { worker: WORKER, queue: this.options.queueName, reason: disposition.reason },
      'queue receiving paused',
    );
  }

  /** One receive of one message; what arrives once stop() was called is released unhandled. */
  private async pass(): Promise<void> {
    const receiving = this.receive();
    this.receiving.add(receiving);
    const received = await receiving.finally(() => this.receiving.delete(receiving));
    if (received === undefined) {
      return;
    }
    if (this.stopping) {
      this.released += 1;
      await this.giveBack(received);
      return;
    }
    await this.handleOne(received);
  }

  private async receive(): Promise<Received | undefined> {
    const queueUrl = await this.queues.urlOf(this.options.queueName);
    const { Messages } = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 1,
        WaitTimeSeconds: this.options.waitTimeSeconds,
        MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
        MessageAttributeNames: ['correlationId', ...TRACE_CONTEXT_ATTRIBUTE_NAMES],
      }),
      {
        abortSignal: AbortSignal.timeout(
          (this.options.waitTimeSeconds + RECEIVE_DEADLINE_MARGIN_SECONDS) * 1000,
        ),
      },
    );
    const [message] = Messages ?? [];
    return message === undefined ? undefined : receivedFrom(message);
  }

  /** Handles one message, unless the drain deadline gives it up first: then it is released. */
  private async handleOne(received: Received): Promise<void> {
    let giveUp: () => void = () => {};
    const givenUp = new Promise<'GIVEN_UP'>((resolve) => {
      giveUp = () => resolve('GIVEN_UP');
    });
    const handling: Handling = {
      received,
      abandoned: false,
      abandon: () => {
        handling.abandoned = true;
        giveUp();
      },
      givenUp,
    };
    this.handling.add(handling);
    try {
      const work = this.process(handling);
      if ((await Promise.race([work, handling.givenUp])) !== 'GIVEN_UP') {
        return;
      }
      // The handler goes on in the background; its disposition is not applied.
      work.catch(() => {});
      this.unfinished += 1;
      await this.giveBack(received);
    } finally {
      this.handling.delete(handling);
    }
  }

  /**
   * Handles one message inside a CONSUMER span that continues the producer's trace, or starts one
   * when the message carries no valid context.
   */
  private process(handling: Handling): Promise<void> {
    const { message, traceContext } = handling.received;
    return tracer().startActiveSpan(
      `process ${this.options.queueName}`,
      {
        kind: SpanKind.CONSUMER,
        attributes: {
          'messaging.system': 'aws_sqs',
          'messaging.destination.name': this.options.queueName,
          'messaging.operation.name': 'process',
          'messaging.message.id': message.brokerMessageId,
          'app.receive_count': message.receiveCount,
        },
      },
      traceContext,
      async (span) => {
        try {
          return await this.processInSpan(handling, span);
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.setAttribute('error.type', errorTypeOf(error));
          throw error;
        } finally {
          span.end();
        }
      },
    );
  }

  private processInSpan(handling: Handling, span: Span): Promise<void> {
    const { message } = handling.received;
    return runWithCorrelationId(message.correlationId, async () => {
      const startedAt = performance.now();
      const answered = await this.decide(message);
      this.holdReceivingIfDown(answered);
      const decided = this.withinLimit(answered, message.receiveCount);
      recordDisposition(span, decided);
      if (handling.abandoned) {
        return;
      }
      const settled = await this.apply(handling, decided);
      if (handling.abandoned) {
        return;
      }
      // A dead letter that could not be sent stayed on the queue with a backoff: a retry.
      const disposition = settled ? decided : deadLetterSendFailed(decided);
      if (disposition !== decided) {
        recordDisposition(span, disposition);
      }
      const durationMs = performance.now() - startedAt;
      this.metrics.observe('queue_message_handling_seconds', durationMs / 1000, {
        disposition: disposition.action,
      });
      this.logHandled(message, disposition, durationMs);
    });
  }

  /**
   * The handler's disposition; a handler that throws (a bug of its own) asks for a retry. The
   * disposition keeps only the error name, so the stack frames are logged here.
   */
  private async decide(message: QueueMessage): Promise<Disposition> {
    try {
      return await this.handler.handle(message);
    } catch (error) {
      this.logger.error(
        {
          brokerMessageId: message.brokerMessageId,
          receiveCount: message.receiveCount,
          ...safeErrorFields(error),
        },
        'queue message handler failed',
      );
      return {
        action: 'RETRY',
        reason: 'UNEXPECTED_ERROR',
        detail: error instanceof Error ? error.name : typeof error,
      };
    }
  }

  /** A RETRY on the last allowed receive goes to the dead-letter queue instead. */
  private withinLimit(disposition: Disposition, receiveCount: number): Disposition {
    if (disposition.action !== 'RETRY' || receiveCount < this.options.maxReceiveCount) {
      return disposition;
    }
    return {
      action: 'DEAD_LETTER',
      reason: RETRIES_EXHAUSTED,
      detail: reasonAndDetail(disposition),
      ...(disposition.messageId === undefined ? {} : { messageId: disposition.messageId }),
    };
  }

  /** Applies the disposition; false when a dead letter could not be sent, so the message stays. */
  private async apply(handling: Handling, disposition: Disposition): Promise<boolean> {
    const { received } = handling;
    switch (disposition.action) {
      case 'ACK':
        await this.deleteMessage(received);
        return true;
      case 'RETRY':
        await this.backOff(received, disposition.reason);
        return true;
      case 'DEAD_LETTER': {
        // Send first and delete only then: a failed send leaves the message to come back.
        const sent = await this.sendToDeadLetterQueue(received, disposition);
        if (handling.abandoned) {
          // The drain timeout released it already.
          return sent;
        }
        if (sent) {
          await this.deleteMessage(received);
        } else {
          // Not back at once: the group waits out a backoff instead of spinning on the message.
          await this.backOff(received, DEAD_LETTER_SEND_FAILED);
        }
        return sent;
      }
    }
  }

  /** The visibility of a retry, by the receive count of the message. */
  private async backOff(received: Received, reason: string): Promise<void> {
    this.metrics.increment('queue_message_retries_total', { reason });
    await this.changeVisibility(received, retryVisibilitySeconds(received.message.receiveCount));
  }

  private async sendToDeadLetterQueue(
    received: Received,
    disposition: Extract<Disposition, { readonly action: 'DEAD_LETTER' }>,
  ): Promise<boolean> {
    const { message } = received;
    try {
      const queueUrl = await this.queues.urlOf(this.options.deadLetterQueueName);
      const input = deadLetterMessage(
        queueUrl,
        {
          brokerMessageId: message.brokerMessageId,
          body: message.body,
          groupId: received.groupId,
          receiveCount: message.receiveCount,
          correlationId: message.correlationId,
          queueName: this.options.queueName,
        },
        disposition.reason,
        disposition.detail,
        new Date(),
      );
      await this.client.send(new SendMessageCommand(input), { abortSignal: this.callDeadline() });
    } catch (error) {
      this.callFailed('SendMessage', received, error);
      return false;
    }
    this.metrics.increment('queue_messages_dead_lettered_total', { reason: disposition.reason });
    return true;
  }

  private async deleteMessage(received: Received): Promise<void> {
    try {
      const queueUrl = await this.queues.urlOf(this.options.queueName);
      await this.client.send(
        new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: received.receiptHandle }),
        { abortSignal: this.callDeadline() },
      );
    } catch (error) {
      // The message comes back after its visibility timeout and is acked as a duplicate.
      this.callFailed('DeleteMessage', received, error);
    }
  }

  private async changeVisibility(received: Received, seconds: number): Promise<void> {
    try {
      const queueUrl = await this.queues.urlOf(this.options.queueName);
      await this.client.send(
        new ChangeMessageVisibilityCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: received.receiptHandle,
          VisibilityTimeout: seconds,
        }),
        { abortSignal: this.callDeadline() },
      );
    } catch (error) {
      // The message comes back once the visibility it already has ends.
      this.callFailed('ChangeMessageVisibility', received, error);
    }
  }

  /**
   * Gives a message back during stop() (visibility 0), in its correlation context. The receives
   * still in progress end first: another loop would receive the message again, and every such
   * receive counts against its limit.
   */
  private async giveBack(received: Received): Promise<void> {
    await Promise.allSettled([...this.receiving]);
    await runWithCorrelationId(received.message.correlationId, () =>
      this.changeVisibility(received, 0),
    );
  }

  /** The deadline of one call, cut short when stop() runs out of time. */
  private callDeadline(): AbortSignal {
    return AbortSignal.any([AbortSignal.timeout(SQS_CALL_TIMEOUT_MS), this.calls.signal]);
  }

  private callFailed(operation: QueueOperation, received: Received, error: unknown): void {
    this.logger.warn(
      { operation, brokerMessageId: received.message.brokerMessageId, ...safeErrorFields(error) },
      'queue call failed',
    );
  }

  private logHandled(message: QueueMessage, disposition: Disposition, durationMs: number): void {
    const fields: Record<string, unknown> = {
      brokerMessageId: message.brokerMessageId,
      ...(disposition.messageId === undefined ? {} : { messageId: disposition.messageId }),
      receiveCount: message.receiveCount,
      disposition: disposition.action,
      reason: disposition.reason,
      ...(disposition.action === 'ACK' || disposition.detail === undefined
        ? {}
        : { detail: disposition.detail }),
      durationMs,
    };
    switch (disposition.action) {
      case 'ACK':
        this.logger.info(fields, 'queue message handled');
        return;
      case 'RETRY':
        this.logger.warn(fields, 'queue message handled');
        return;
      case 'DEAD_LETTER':
        this.logger.error(fields, 'queue message handled');
        return;
    }
  }

  /** Waits `ms`, or until stop(). A zero pause still yields, so I/O and timers get a turn. */
  private pause(ms: number): Promise<void> {
    if (ms === 0 || this.stopping) {
      return new Promise((resolve) => setImmediate(resolve));
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wakers.add(done);
    });
  }
}
