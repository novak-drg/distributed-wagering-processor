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

export interface SqsQueueConsumerOptions {
  readonly queueName: string;
  readonly deadLetterQueueName: string;
  /** Receives after which a message that still asks for a retry goes to the dead-letter queue. */
  readonly maxReceiveCount: number;
  readonly waitTimeSeconds: number;
  readonly maxMessages: number;
  readonly drainTimeoutMs: number;
  readonly maxFailureDelayMs: number;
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

/** What the group does after one message. */
type Next = 'CONTINUE' | 'STOP_GROUP';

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
 * The groups of a batch run in parallel and the messages of a group in order; the next receive
 * waits for the whole batch. After a RETRY, or a dead letter that could not be sent (which backs
 * off like a retry), the rest of the group is released (visibility 0) so the group comes back in
 * its original order.
 */
export class SqsQueueConsumer {
  /** The running loop, until it has really ended. */
  private running: Promise<void> | undefined;
  private stopping = false;
  /** The stop in progress, shared by every caller of stop(). */
  private stopped: Promise<void> | undefined;
  /** Ends the current failure pause early. */
  private wake: (() => void) | undefined;
  /** Aborts every delete, visibility change and send still running when stop() runs out of time. */
  private calls = new AbortController();
  private readonly handling = new Set<Handling>();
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
    assertInteger(options.maxMessages, 1, 10, 'maxMessages');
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
    this.running = this.loop().finally(() => {
      this.running = undefined;
      this.stopped = undefined;
    });
  }

  /**
   * Stops receiving, lets messages being handled finish until drainTimeoutMs, releases the rest.
   * A receive in progress is not aborted: what it brings is released without being handled. The
   * releases the drain timeout starts get a short grace; then every queue call still running is
   * aborted, so a hanging SQS cannot hold stop() past drainTimeoutMs plus that grace.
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
    this.wake?.();
    this.stopped = this.drain(running);
    return this.stopped;
  }

  private async drain(running: Promise<void>): Promise<void> {
    // True only when the loop, releases included, ended before the drain timeout.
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

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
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

  /** One receive and its batch; what arrives once stop() was called is released unhandled. */
  private async pass(): Promise<void> {
    const batch = await this.receive();
    if (this.stopping) {
      await this.releaseUnhandled(batch);
      return;
    }
    const groups = new Map<string, Received[]>();
    for (const received of batch) {
      const group = groups.get(received.groupId);
      if (group === undefined) {
        groups.set(received.groupId, [received]);
      } else {
        group.push(received);
      }
    }
    // Every group settles before the next receive, even when one of them failed.
    const results = await Promise.allSettled(
      [...groups.values()].map((group) => this.handleGroup(group)),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure !== undefined) {
      throw failure.reason;
    }
  }

  private async receive(): Promise<Received[]> {
    const queueUrl = await this.queues.urlOf(this.options.queueName);
    const { Messages } = await this.client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: this.options.maxMessages,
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
    return (Messages ?? []).flatMap((message) => {
      const received = receivedFrom(message);
      return received === undefined ? [] : [received];
    });
  }

  private async handleGroup(group: readonly Received[]): Promise<void> {
    for (const [index, received] of group.entries()) {
      if (this.stopping) {
        await this.releaseUnhandled(group.slice(index));
        return;
      }
      if ((await this.handleOne(received)) === 'STOP_GROUP') {
        await this.releaseUnhandled(group.slice(index + 1));
        return;
      }
    }
  }

  /** Handles one message, unless the drain deadline gives it up first: then it is released. */
  private async handleOne(received: Received): Promise<Next> {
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
      const first = await Promise.race([work, handling.givenUp]);
      if (first !== 'GIVEN_UP') {
        return first;
      }
      // The handler goes on in the background; its disposition is not applied.
      work.catch(() => {});
      this.unfinished += 1;
      await runWithCorrelationId(received.message.correlationId, () =>
        this.changeVisibility(received, 0),
      );
      return 'STOP_GROUP';
    } finally {
      this.handling.delete(handling);
    }
  }

  /**
   * Handles one message inside a CONSUMER span that continues the producer's trace, or starts one
   * when the message carries no valid context.
   */
  private process(handling: Handling): Promise<Next> {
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

  private processInSpan(handling: Handling, span: Span): Promise<Next> {
    const { message } = handling.received;
    return runWithCorrelationId(message.correlationId, async () => {
      const startedAt = performance.now();
      const decided = this.withinLimit(await this.decide(message), message.receiveCount);
      recordDisposition(span, decided);
      if (handling.abandoned) {
        return 'STOP_GROUP';
      }
      const settled = await this.apply(handling, decided);
      if (handling.abandoned) {
        return 'STOP_GROUP';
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
      return disposition.action === 'RETRY' ? 'STOP_GROUP' : 'CONTINUE';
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

  /** Gives messages back at once (visibility 0), each in its own correlation context. */
  private async releaseUnhandled(messages: readonly Received[]): Promise<void> {
    if (this.stopping) {
      this.released += messages.length;
    }
    await Promise.all(
      messages.map((received) =>
        runWithCorrelationId(received.message.correlationId, () =>
          this.changeVisibility(received, 0),
        ),
      ),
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
    if (ms === 0) {
      return new Promise((resolve) => setImmediate(resolve));
    }
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }
}
