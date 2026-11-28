import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  type Message,
  ReceiptHandleIsInvalid,
  ReceiveMessageCommand,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { getCorrelationId } from '../../observability/logging/request-context.ts';
import { registerTracing } from '../../observability/tracing/tracing-sdk.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import {
  DEAD_LETTER_DETAIL_MAX_LENGTH,
  type Disposition,
  type QueueMessage,
  type QueueMessageHandler,
} from '../application/queue-message.ts';
import { QueueUrls } from './queue-urls.ts';
import {
  retryVisibilitySeconds,
  SqsQueueConsumer,
  type SqsQueueConsumerOptions,
} from './sqs-queue-consumer.ts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const QUEUE = 'wager-transactions.fifo';
const DLQ = 'wager-transactions-dlq.fifo';
const urlOf = (name: string) => `http://sqs.local/000000000000/${name}`;

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Lets the event loop turn until `condition` holds. */
async function pollFor(condition: () => boolean): Promise<void> {
  while (!condition()) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Lets pending immediates and promise jobs run, `count` times. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

type Operation = 'ReceiveMessage' | 'DeleteMessage' | 'ChangeMessageVisibility' | 'SendMessage';

interface Call {
  readonly operation: Operation;
  // biome-ignore lint/suspicious/noExplicitAny: inputs of several command types, read by the tests
  readonly input: any;
  readonly abortSignal: unknown;
}

function operationOf(command: unknown): Operation | 'GetQueueUrl' {
  if (command instanceof GetQueueUrlCommand) return 'GetQueueUrl';
  if (command instanceof ReceiveMessageCommand) return 'ReceiveMessage';
  if (command instanceof DeleteMessageCommand) return 'DeleteMessage';
  if (command instanceof ChangeMessageVisibilityCommand) return 'ChangeMessageVisibility';
  if (command instanceof SendMessageCommand) return 'SendMessage';
  throw new Error('unexpected command');
}

/**
 * An SQS client over scripted batches. A receive with no batch waiting stays pending, as a long
 * poll does, until push() or endPoll(); so the test decides when a receive ends.
 */
class FakeSqs {
  readonly calls: Call[] = [];
  private readonly batches: Message[][] = [];
  private pendingReceive: ((messages: Message[]) => void) | undefined;
  private receives = 0;
  private readonly receiveWaiters: { count: number; resolve: () => void }[] = [];
  private readonly failures = new Map<Operation, unknown[]>();
  // biome-ignore lint/suspicious/noExplicitAny: see Call.input
  private readonly hanging = new Map<Operation, (input: any) => boolean>();

  readonly client = {
    send: (command: { input: unknown }, options?: { abortSignal?: unknown }) =>
      this.send(command, options),
  } as unknown as SQSClient;

  /** One batch for the next receive (or the one waiting). */
  push(...messages: Message[]): void {
    const pending = this.pendingReceive;
    if (pending === undefined) {
      this.batches.push(messages);
      return;
    }
    this.pendingReceive = undefined;
    pending(messages);
  }

  /** Ends the receive waiting, if any, with no message. */
  endPoll(): void {
    this.push();
  }

  /** The next call of `operation` throws `error`. */
  fail(operation: Operation, error: unknown): void {
    this.failures.set(operation, [...(this.failures.get(operation) ?? []), error]);
  }

  /**
   * From now on, calls of `operation` (those whose input passes `when`) never answer: they end
   * only when their signal aborts.
   */
  // biome-ignore lint/suspicious/noExplicitAny: see Call.input
  hang(operation: Operation, when: (input: any) => boolean = () => true): void {
    this.hanging.set(operation, when);
  }

  /** Resolves once `count` receives have started. */
  receivesStarted(count: number): Promise<void> {
    if (this.receives >= count) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.receiveWaiters.push({ count, resolve }));
  }

  of(operation: Operation): Call[] {
    return this.calls.filter((call) => call.operation === operation);
  }

  private async send(command: { input: unknown }, options?: { abortSignal?: unknown }) {
    const operation = operationOf(command);
    // biome-ignore lint/suspicious/noExplicitAny: see Call.input
    const input = command.input as any;
    if (operation === 'GetQueueUrl') {
      return { QueueUrl: urlOf(input.QueueName), $metadata: {} };
    }
    this.calls.push({ operation, input, abortSignal: options?.abortSignal });
    const failure = this.failures.get(operation)?.shift();
    if (operation === 'ReceiveMessage') {
      this.receives += 1;
      for (const waiter of this.receiveWaiters.filter((w) => w.count <= this.receives)) {
        waiter.resolve();
      }
    }
    if (failure !== undefined) {
      throw failure;
    }
    if (this.hanging.get(operation)?.(input) === true) {
      const signal = options?.abortSignal as AbortSignal;
      await new Promise((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
        }
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    if (operation !== 'ReceiveMessage') {
      return { $metadata: {} };
    }
    const batch = this.batches.shift();
    const messages =
      batch ??
      (await new Promise<Message[]>((resolve) => {
        this.pendingReceive = resolve;
      }));
    return { Messages: messages, $metadata: {} };
  }
}

/** A message of group `group` whose body is `id`. */
function sqsMessage(id: string, group: string, receiveCount = 1, changes: Partial<Message> = {}) {
  return {
    MessageId: `broker-${id}`,
    ReceiptHandle: `receipt-${id}`,
    Body: id,
    Attributes: { ApproximateReceiveCount: String(receiveCount), MessageGroupId: group },
    MessageAttributes: { correlationId: { DataType: 'String', StringValue: `correlation-${id}` } },
    ...changes,
  } satisfies Message;
}

const ACK: Disposition = { action: 'ACK', reason: 'PROCESSED', messageId: 'msg' };

type Step = Disposition | Error | Deferred<Disposition>;

/** A handler that answers each body with its step (ACK by default) and records what it saw. */
function scriptedHandler(steps: Record<string, Step> = {}) {
  const handled: QueueMessage[] = [];
  const correlations: (string | undefined)[] = [];
  const reached = new Map<string, Deferred<void>>();
  const reachedOf = (body: string): Deferred<void> => {
    const known = reached.get(body) ?? deferred();
    reached.set(body, known);
    return known;
  };
  const handler: QueueMessageHandler = {
    handle: async (message) => {
      handled.push(message);
      correlations.push(getCorrelationId());
      reachedOf(message.body).resolve();
      const step = steps[message.body] ?? ACK;
      if (step instanceof Error) {
        throw step;
      }
      return 'promise' in step ? step.promise : step;
    },
  };
  return {
    handler,
    handled,
    correlations,
    bodies: () => handled.map((message) => message.body),
    reached: (body: string) => reachedOf(body).promise,
  };
}

interface Line {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly fields: LogFields;
  readonly message: string;
  readonly correlationId: string | undefined;
}

class CapturingLogger implements ApplicationLogger {
  readonly lines: Line[] = [];

  debug(fields: LogFields, message: string): void {
    this.keep('debug', fields, message);
  }

  info(fields: LogFields, message: string): void {
    this.keep('info', fields, message);
  }

  warn(fields: LogFields, message: string): void {
    this.keep('warn', fields, message);
  }

  error(fields: LogFields, message: string): void {
    this.keep('error', fields, message);
  }

  withMessage(message: string): Line[] {
    return this.lines.filter((line) => line.message === message);
  }

  private keep(level: Line['level'], fields: LogFields, message: string): void {
    this.lines.push({ level, fields, message, correlationId: getCorrelationId() });
  }
}

class RecordingMetrics implements Metrics {
  readonly increments: { name: CounterName; labels?: MetricLabels }[] = [];
  readonly observations: { name: HistogramName; value: number; labels?: MetricLabels }[] = [];

  increment(name: CounterName, labels?: MetricLabels): void {
    this.increments.push({ name, labels });
  }

  observe(name: HistogramName, value: number, labels?: MetricLabels): void {
    this.observations.push({ name, value, labels });
  }
}

function options(overrides: Partial<SqsQueueConsumerOptions> = {}): SqsQueueConsumerOptions {
  return {
    queueName: QUEUE,
    deadLetterQueueName: DLQ,
    maxReceiveCount: 5,
    waitTimeSeconds: 5,
    maxMessages: 10,
    drainTimeoutMs: 60_000,
    maxFailureDelayMs: 0,
    ...overrides,
  };
}

function setup(steps: Record<string, Step> = {}, overrides: Partial<SqsQueueConsumerOptions> = {}) {
  const sqs = new FakeSqs();
  const script = scriptedHandler(steps);
  const metrics = new RecordingMetrics();
  const logger = new CapturingLogger();
  const consumer = new SqsQueueConsumer(
    sqs.client,
    new QueueUrls(sqs.client),
    script.handler,
    metrics,
    logger,
    options(overrides),
  );
  /** Stops the consumer and ends the receive it is waiting in. */
  const stop = async (): Promise<void> => {
    const stopped = consumer.stop();
    sqs.endPoll();
    await stopped;
  };
  return { sqs, script, metrics, logger, consumer, stop };
}

describe('retryVisibilitySeconds', () => {
  it('doubles from 1 second on the first receive and stops at 300', () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 9].map(retryVisibilitySeconds)).toEqual([
      1, 2, 4, 8, 16, 32, 64, 128, 256,
    ]);
    expect(retryVisibilitySeconds(10)).toBe(300);
    expect(retryVisibilitySeconds(1_000)).toBe(300);
  });
});

describe('SqsQueueConsumer', () => {
  it('refuses options outside what SQS and the loop allow', () => {
    const sqs = new FakeSqs();
    const build = (overrides: Partial<SqsQueueConsumerOptions>) =>
      new SqsQueueConsumer(
        sqs.client,
        new QueueUrls(sqs.client),
        scriptedHandler().handler,
        new RecordingMetrics(),
        new CapturingLogger(),
        options(overrides),
      );

    for (const overrides of [
      { maxMessages: 0 },
      { maxMessages: 11 },
      { waitTimeSeconds: 21 },
      { waitTimeSeconds: 1.5 },
      { maxReceiveCount: 0 },
      { drainTimeoutMs: -1 },
      { maxFailureDelayMs: Number.NaN },
    ]) {
      expect(() => build(overrides)).toThrow(RangeError);
    }
  });

  it('long polls with the attributes it needs, under a deadline', async () => {
    const { sqs, consumer, stop } = setup({}, { waitTimeSeconds: 3, maxMessages: 7 });

    consumer.start();
    await sqs.receivesStarted(1);
    await stop();

    const [receive] = sqs.of('ReceiveMessage');
    expect(receive?.input).toEqual({
      QueueUrl: urlOf(QUEUE),
      MaxNumberOfMessages: 7,
      WaitTimeSeconds: 3,
      MessageSystemAttributeNames: ['ApproximateReceiveCount', 'MessageGroupId'],
      MessageAttributeNames: ['correlationId', 'traceparent', 'tracestate'],
    });
    expect(receive?.abortSignal).toBeInstanceOf(AbortSignal);
  });

  it('acks by deleting, inside the correlation context of the message', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'ACK', reason: 'PROCESSED', messageId: 'msg-1' },
    });
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.handled).toEqual([
      {
        brokerMessageId: 'broker-A1',
        body: 'A1',
        receiveCount: 1,
        correlationId: 'correlation-A1',
      },
    ]);
    expect(script.correlations).toEqual(['correlation-A1']);
    expect(sqs.of('DeleteMessage').map((call) => call.input)).toEqual([
      { QueueUrl: urlOf(QUEUE), ReceiptHandle: 'receipt-A1' },
    ]);
    expect(sqs.of('DeleteMessage')[0]?.abortSignal).toBeInstanceOf(AbortSignal);
    const [line] = logger.withMessage('queue message handled');
    expect(line?.level).toBe('info');
    expect(line?.correlationId).toBe('correlation-A1');
    expect(line?.fields).toEqual({
      brokerMessageId: 'broker-A1',
      messageId: 'msg-1',
      receiveCount: 1,
      disposition: 'ACK',
      reason: 'PROCESSED',
      durationMs: expect.any(Number),
    });
    expect(metrics.observations).toEqual([
      {
        name: 'queue_message_handling_seconds',
        value: Number(line?.fields.durationMs) / 1000,
        labels: { disposition: 'ACK' },
      },
    ]);
  });

  it('observes the handling time in seconds, from the handler to the disposition applied', async () => {
    const slow = deferred<Disposition>();
    const { sqs, script, metrics, consumer, stop } = setup({ A1: slow });
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await script.reached('A1');
    const handlerStartedAt = performance.now();
    setTimeout(() => slow.resolve(ACK), 50);
    await sqs.receivesStarted(2);
    const appliedWithin = (performance.now() - handlerStartedAt) / 1000;
    await stop();

    const [observation] = metrics.observations;
    expect(observation?.name).toBe('queue_message_handling_seconds');
    // At least the 50 ms the handler took, and never more than the test itself waited.
    expect(observation?.value).toBeGreaterThanOrEqual(0.045);
    expect(observation?.value).toBeLessThanOrEqual(appliedWithin + 0.05);
  });

  it('runs groups in parallel and the messages of a group in order', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, consumer, stop } = setup({ A1: a1 });
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'), sqsMessage('B1', 'B'));

    consumer.start();
    await script.reached('B1');
    await turns(5);

    expect(script.bodies()).toEqual(['A1', 'B1']);
    expect(sqs.of('ReceiveMessage')).toHaveLength(1);

    a1.resolve(ACK);
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies()).toEqual(['A1', 'B1', 'A2']);
    expect(
      sqs
        .of('DeleteMessage')
        .map((call) => call.input.ReceiptHandle)
        .sort(),
    ).toEqual(['receipt-A1', 'receipt-A2', 'receipt-B1']);
  });

  it('backs a retry off by its receive count and releases the rest of its group', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', messageId: 'msg-1' },
    });
    sqs.push(
      sqsMessage('A1', 'A', 3),
      sqsMessage('A2', 'A'),
      sqsMessage('A3', 'A'),
      sqsMessage('B1', 'B'),
    );

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies().sort()).toEqual(['A1', 'B1']);
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([
      ['receipt-A1', 4],
      ['receipt-A2', 0],
      ['receipt-A3', 0],
    ]);
    expect(sqs.of('DeleteMessage').map((call) => call.input.ReceiptHandle)).toEqual(['receipt-B1']);
    expect(metrics.increments).toEqual([
      { name: 'queue_message_retries_total', labels: { reason: 'LOCK_TIMEOUT' } },
    ]);
    const retried = logger
      .withMessage('queue message handled')
      .find((line) => line.level === 'warn');
    expect(retried?.fields).toMatchObject({
      brokerMessageId: 'broker-A1',
      receiveCount: 3,
      disposition: 'RETRY',
      reason: 'LOCK_TIMEOUT',
    });
  });

  it('sends a retry on the last allowed receive to the dead-letter queue, then deletes it', async () => {
    const { sqs, metrics, logger, consumer, stop } = setup(
      {
        A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', messageId: 'msg-1' },
        B1: { action: 'RETRY', reason: 'UNEXPECTED_ERROR', detail: 'TypeError' },
      },
      { maxReceiveCount: 5 },
    );
    sqs.push(sqsMessage('A1', 'A', 5), sqsMessage('B1', 'B', 7));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    const sent = sqs.of('SendMessage').map((call) => call.input);
    expect(sent.map((input) => input.QueueUrl)).toEqual([urlOf(DLQ), urlOf(DLQ)]);
    const a1 = sent.find((input) => input.MessageDeduplicationId === 'broker-A1');
    expect(a1).toMatchObject({ MessageBody: 'A1', MessageGroupId: 'A' });
    expect(a1?.MessageAttributes).toMatchObject({
      deadLetterReason: { DataType: 'String', StringValue: 'RETRIES_EXHAUSTED' },
      deadLetterDetail: { DataType: 'String', StringValue: 'LOCK_TIMEOUT' },
      sourceMessageId: { DataType: 'String', StringValue: 'broker-A1' },
      sourceQueue: { DataType: 'String', StringValue: QUEUE },
      receiveCount: { DataType: 'Number', StringValue: '5' },
      correlationId: { DataType: 'String', StringValue: 'correlation-A1' },
    });
    const b1 = sent.find((input) => input.MessageDeduplicationId === 'broker-B1');
    expect(b1?.MessageAttributes.deadLetterDetail.StringValue).toBe('UNEXPECTED_ERROR: TypeError');
    // Each copy is sent before its source is deleted.
    const order = sqs.calls.map(
      (call) =>
        `${call.operation}:${call.input.MessageDeduplicationId ?? call.input.ReceiptHandle}`,
    );
    expect(order.indexOf('SendMessage:broker-A1')).toBeLessThan(
      order.indexOf('DeleteMessage:receipt-A1'),
    );
    expect(order.indexOf('SendMessage:broker-B1')).toBeLessThan(
      order.indexOf('DeleteMessage:receipt-B1'),
    );
    expect(sqs.of('ChangeMessageVisibility')).toEqual([]);
    expect(metrics.increments).toEqual([
      { name: 'queue_messages_dead_lettered_total', labels: { reason: 'RETRIES_EXHAUSTED' } },
      { name: 'queue_messages_dead_lettered_total', labels: { reason: 'RETRIES_EXHAUSTED' } },
    ]);
    const [line] = logger
      .withMessage('queue message handled')
      .filter((candidate) => candidate.fields.brokerMessageId === 'broker-A1');
    expect(line?.level).toBe('error');
    expect(line?.fields).toMatchObject({
      messageId: 'msg-1',
      disposition: 'DEAD_LETTER',
      reason: 'RETRIES_EXHAUSTED',
      detail: 'LOCK_TIMEOUT',
    });
  });

  it('cuts the detail of a retry it dead-letters at the limit, in the log line as in the attribute', async () => {
    const detail = 'x'.repeat(DEAD_LETTER_DETAIL_MAX_LENGTH);
    const { sqs, logger, consumer, stop } = setup(
      { A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', detail } },
      { maxReceiveCount: 5 },
    );
    sqs.push(sqsMessage('A1', 'A', 5));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    const [line] = logger.withMessage('queue message handled');
    expect(line?.fields).toMatchObject({ disposition: 'DEAD_LETTER', reason: 'RETRIES_EXHAUSTED' });
    // "LOCK_TIMEOUT: " and the detail would be 1038 characters.
    const logged = String(line?.fields.detail);
    expect(logged).toHaveLength(DEAD_LETTER_DETAIL_MAX_LENGTH);
    expect(logged).toBe(`LOCK_TIMEOUT: ${detail}`.slice(0, DEAD_LETTER_DETAIL_MAX_LENGTH));
    const [sent] = sqs.of('SendMessage').map((call) => call.input);
    expect(sent?.MessageAttributes.deadLetterDetail.StringValue).toBe(logged);
  });

  it('backs off a message whose dead letter could not be sent and releases the rest of its group', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-1' },
    });
    sqs.fail('SendMessage', Object.assign(new Error('secret-value'), { name: 'TimeoutError' }));
    sqs.push(sqsMessage('A1', 'A', 3), sqsMessage('A2', 'A'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies()).toEqual(['A1']);
    expect(sqs.of('DeleteMessage')).toEqual([]);
    // A1 waits a backoff by its receive count, as a retry does; A2 comes back with it, in order.
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([
      ['receipt-A1', 4],
      ['receipt-A2', 0],
    ]);
    expect(metrics.increments).toEqual([
      { name: 'queue_message_retries_total', labels: { reason: 'DEAD_LETTER_SEND_FAILED' } },
    ]);
    const [failed] = logger.withMessage('queue call failed');
    expect(failed?.level).toBe('warn');
    expect(failed?.correlationId).toBe('correlation-A1');
    expect(failed?.fields).toMatchObject({
      operation: 'SendMessage',
      brokerMessageId: 'broker-A1',
      errorName: 'TimeoutError',
    });
    expect(JSON.stringify(logger.lines)).not.toContain('secret-value');
  });

  it('logs and measures a dead letter that could not be sent as the retry it became', async () => {
    const { sqs, metrics, logger, consumer, stop } = setup(
      {
        A1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-1' },
        B1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', detail: 'lock wait', messageId: 'msg-2' },
      },
      { maxReceiveCount: 5 },
    );
    sqs.fail('SendMessage', Object.assign(new Error('down'), { name: 'TimeoutError' }));
    sqs.fail('SendMessage', Object.assign(new Error('down'), { name: 'TimeoutError' }));
    sqs.push(sqsMessage('A1', 'A', 3), sqsMessage('B1', 'B', 5));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(sqs.of('SendMessage')).toHaveLength(2);
    expect(sqs.of('DeleteMessage')).toEqual([]);
    const lines = logger.withMessage('queue message handled');
    const lineOf = (brokerMessageId: string) =>
      lines.find((line) => line.fields.brokerMessageId === brokerMessageId);
    expect(lines.map((line) => line.level)).toEqual(['warn', 'warn']);
    expect(lineOf('broker-A1')?.fields).toEqual({
      brokerMessageId: 'broker-A1',
      messageId: 'msg-1',
      receiveCount: 3,
      disposition: 'RETRY',
      reason: 'DEAD_LETTER_SEND_FAILED',
      detail: 'WALLET_NOT_FOUND',
      durationMs: expect.any(Number),
    });
    expect(lineOf('broker-B1')?.fields).toMatchObject({
      disposition: 'RETRY',
      reason: 'DEAD_LETTER_SEND_FAILED',
      detail: 'RETRIES_EXHAUSTED: LOCK_TIMEOUT: lock wait',
    });
    expect(metrics.observations.map((observation) => observation.labels)).toEqual([
      { disposition: 'RETRY' },
      { disposition: 'RETRY' },
    ]);
    expect(metrics.increments).toEqual([
      { name: 'queue_message_retries_total', labels: { reason: 'DEAD_LETTER_SEND_FAILED' } },
      { name: 'queue_message_retries_total', labels: { reason: 'DEAD_LETTER_SEND_FAILED' } },
    ]);
  });

  it('goes on with the group when the delete of an ack fails', async () => {
    const { sqs, script, logger, consumer, stop } = setup();
    sqs.fail('DeleteMessage', new ReceiptHandleIsInvalid({ message: 'expired', $metadata: {} }));
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies()).toEqual(['A1', 'A2']);
    expect(logger.withMessage('queue call failed').map((line) => line.fields)).toEqual([
      expect.objectContaining({
        operation: 'DeleteMessage',
        brokerMessageId: 'broker-A1',
        errorName: 'ReceiptHandleIsInvalid',
      }),
    ]);
  });

  it('retries a message whose handler throws, naming only the error', async () => {
    const { sqs, metrics, logger, consumer, stop } = setup({ A1: new TypeError('secret-value') });
    sqs.push(sqsMessage('A1', 'A', 2));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(sqs.of('ChangeMessageVisibility').map(({ input }) => input.VisibilityTimeout)).toEqual([
      2,
    ]);
    expect(logger.withMessage('queue message handled')[0]?.fields).toMatchObject({
      disposition: 'RETRY',
      reason: 'UNEXPECTED_ERROR',
      detail: 'TypeError',
    });
    // The label is the reason alone, never the detail.
    expect(metrics.increments).toEqual([
      { name: 'queue_message_retries_total', labels: { reason: 'UNEXPECTED_ERROR' } },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain('secret-value');
  });

  it('logs the stack frames of an error that escaped the handler, never its message', async () => {
    const marker = 'marker-5521';
    const { sqs, logger, consumer, stop } = setup({
      A1: new TypeError(`cannot read ${marker}\n    at ${marker} (leak:1:1)`),
    });
    sqs.push(sqsMessage('A1', 'A', 2));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    const [line, ...others] = logger.withMessage('queue message handler failed');
    expect(others).toEqual([]);
    expect(line?.level).toBe('error');
    expect(line?.correlationId).toBe('correlation-A1');
    expect(line?.fields).toMatchObject({
      brokerMessageId: 'broker-A1',
      receiveCount: 2,
      errorName: 'TypeError',
    });
    const frames = String(line?.fields.stack).split('\n');
    expect(frames.length).toBeGreaterThan(0);
    expect(frames.every((frame) => frame.trimStart().startsWith('at '))).toBe(true);
    expect(JSON.stringify(logger.lines)).not.toContain(marker);
  });

  it('logs nothing of its own when the handler answers with a disposition', async () => {
    const { sqs, logger, consumer, stop } = setup({
      A1: { action: 'RETRY', reason: 'UNEXPECTED_ERROR', detail: 'TypeError', messageId: 'm' },
    });
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(logger.withMessage('queue message handler failed')).toEqual([]);
  });

  it('gives a message without a correlation id its broker id, the same on every delivery', async () => {
    const { sqs, script, logger, consumer, stop } = setup({
      A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT' },
    });
    const withoutCorrelation = (receiveCount: number) =>
      sqsMessage('A1', 'A', receiveCount, { MessageAttributes: {} });
    sqs.push(withoutCorrelation(1));
    sqs.push(withoutCorrelation(2));

    consumer.start();
    await sqs.receivesStarted(3);
    await stop();

    expect(script.handled.map((message) => message.correlationId)).toEqual([
      'broker-A1',
      'broker-A1',
    ]);
    expect(script.correlations).toEqual(['broker-A1', 'broker-A1']);
    expect(logger.withMessage('queue message handled').map((line) => line.correlationId)).toEqual([
      'broker-A1',
      'broker-A1',
    ]);
  });

  it('falls back to a new id when neither the attribute nor the broker id is a safe correlation id', async () => {
    const { sqs, script, consumer, stop } = setup();
    sqs.push(
      sqsMessage('A1', 'A', 1, {
        MessageId: 'not a safe id',
        MessageAttributes: {},
      }),
    );

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.handled[0]?.brokerMessageId).toBe('not a safe id');
    expect(script.handled[0]?.correlationId).toMatch(UUID);
  });

  it('reads a missing or invalid receive count as 1, a missing group as unknown-group, and replaces an unsafe correlation id', async () => {
    const { sqs, script, consumer, stop } = setup({
      A1: { action: 'DEAD_LETTER', reason: 'INVALID_MESSAGE', detail: 'body: is not valid JSON' },
    });
    sqs.push(
      sqsMessage('A1', 'A', 1, {
        Attributes: {},
        MessageAttributes: { correlationId: { DataType: 'String', StringValue: 'has spaces\nx' } },
      }),
      sqsMessage('B1', 'B', 1, {
        Attributes: { ApproximateReceiveCount: 'abc', MessageGroupId: 'B' },
      }),
    );

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    const [a1, b1] = script.handled;
    expect(a1?.receiveCount).toBe(1);
    expect(a1?.correlationId).toBe('broker-A1');
    expect(b1?.receiveCount).toBe(1);
    expect(script.correlations[0]).toBe(a1?.correlationId);
    const [copy] = sqs.of('SendMessage');
    expect(copy?.input.MessageGroupId).toBe('unknown-group');
    expect(copy?.input.MessageAttributes.correlationId.StringValue).toBe(a1?.correlationId);
  });

  it('logs a failed receive and tries again with backoff', async () => {
    const { sqs, script, logger, consumer, stop } = setup();
    sqs.fail('ReceiveMessage', Object.assign(new Error('secret-value'), { code: 'ECONNREFUSED' }));
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await sqs.receivesStarted(3);
    await stop();

    expect(script.bodies()).toEqual(['A1']);
    expect(logger.withMessage('worker pass failed').map((line) => line.fields)).toEqual([
      expect.objectContaining({
        worker: 'queue-consumer',
        queue: QUEUE,
        consecutiveFailures: 1,
        retryInMs: 0,
        errorName: 'Error',
        code: 'ECONNREFUSED',
      }),
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain('secret-value');
  });

  it('counts consecutive failures again from 1 after a receive that succeeds', async () => {
    const { sqs, script, logger, consumer, stop } = setup();
    sqs.fail('ReceiveMessage', new Error('first'));
    sqs.fail('ReceiveMessage', new Error('second'));
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    // The third receive succeeds; the fourth fails.
    await sqs.receivesStarted(3);
    sqs.fail('ReceiveMessage', new Error('third'));
    await sqs.receivesStarted(5);
    await stop();

    expect(script.bodies()).toEqual(['A1']);
    expect(
      logger.withMessage('worker pass failed').map((line) => line.fields.consecutiveFailures),
    ).toEqual([1, 2, 1]);
  });

  it('clears its drain timers when stop() finishes before the drain timeout', async () => {
    const drainTimeoutMs = 43_210;
    const setTimer = spyOn(globalThis, 'setTimeout');
    const clearTimer = spyOn(globalThis, 'clearTimeout');
    try {
      const { sqs, consumer, stop } = setup({}, { drainTimeoutMs });
      consumer.start();
      await sqs.receivesStarted(1);
      await stop();

      const drainTimers = setTimer.mock.calls
        .map((call, index) => ({ delay: call[1], timer: setTimer.mock.results[index]?.value }))
        .filter(({ delay }) => typeof delay === 'number' && delay >= drainTimeoutMs);
      expect(drainTimers).toHaveLength(2);
      const cleared = new Set<unknown>(clearTimer.mock.calls.map((call) => call[0]));
      for (const { timer } of drainTimers) {
        expect(cleared.has(timer)).toBe(true);
      }
    } finally {
      setTimer.mockRestore();
      clearTimer.mockRestore();
    }
  });

  it('gives up the releases of a stop when SQS hangs, and says it did not finish in time', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup({ A1: a1 }, { drainTimeoutMs: 20 });
    sqs.hang('ChangeMessageVisibility');
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    await script.reached('A1');
    await consumer.stop();

    const releases = sqs.of('ChangeMessageVisibility');
    expect(releases.map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout])).toEqual([
      ['receipt-A1', 0],
      ['receipt-A2', 0],
    ]);
    // Both releases were cut short when stop() ran out of time.
    expect(releases.every(({ abortSignal }) => (abortSignal as AbortSignal).aborted)).toBe(true);
    expect(logger.withMessage('queue call failed').map((line) => line.fields.operation)).toEqual([
      'ChangeMessageVisibility',
      'ChangeMessageVisibility',
    ]);
    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: false,
      released: 1,
      unfinished: 1,
    });
    a1.resolve(ACK);
  });

  it('says it did not finish in time when its releases outlast the drain timeout', async () => {
    const { sqs, logger, consumer } = setup(
      { A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT' } },
      { drainTimeoutMs: 20 },
    );
    // The backoff of A1 is answered; the release of A2 after it hangs.
    sqs.hang('ChangeMessageVisibility', (input) => input.VisibilityTimeout === 0);
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    // Nothing is being handled any more: only the release of A2 is left when stop() is called.
    await pollFor(() => sqs.of('ChangeMessageVisibility').length === 2);
    await consumer.stop();

    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: false,
      unfinished: 0,
    });
  });

  it('resolves stop() at once when it never started, and shares one stop between callers', async () => {
    const { sqs, consumer } = setup();

    await consumer.stop();
    consumer.start();
    await sqs.receivesStarted(1);
    const first = consumer.stop();
    const second = consumer.stop();
    sqs.endPoll();

    expect(second).toBe(first);
    await first;
  });

  it('releases what a receive in progress brings once stopping, without handling it', async () => {
    const { sqs, script, logger, consumer } = setup();

    consumer.start();
    await sqs.receivesStarted(1);
    const stopped = consumer.stop();
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('B1', 'B'));
    await stopped;

    expect(script.handled).toEqual([]);
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([
      ['receipt-A1', 0],
      ['receipt-B1', 0],
    ]);
    expect(sqs.of('ReceiveMessage')).toHaveLength(1);
    expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, finishedInTime: true, released: 2, unfinished: 0 },
    ]);
  });

  it('lets the message in progress finish within the drain timeout and releases the rest of its group', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup({ A1: a1 });
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    await script.reached('A1');
    const stopped = consumer.stop();
    a1.resolve(ACK);
    await stopped;

    expect(script.bodies()).toEqual(['A1']);
    expect(sqs.of('DeleteMessage').map(({ input }) => input.ReceiptHandle)).toEqual(['receipt-A1']);
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([['receipt-A2', 0]]);
    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: true,
      released: 1,
      unfinished: 0,
    });
  });

  it('releases a message still being handled at the drain timeout and drops its late disposition', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup({ A1: a1 }, { drainTimeoutMs: 10 });
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    await script.reached('A1');
    await consumer.stop();

    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([
      ['receipt-A1', 0],
      ['receipt-A2', 0],
    ]);
    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: false,
      released: 1,
      unfinished: 1,
    });

    a1.resolve(ACK);
    await turns(10);

    expect(script.bodies()).toEqual(['A1']);
    expect(sqs.of('DeleteMessage')).toEqual([]);
    expect(logger.withMessage('queue message handled')).toEqual([]);
  });
});

describe('SqsQueueConsumer tracing', () => {
  const REMOTE_TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
  const REMOTE_SPAN_ID = 'b7ad6b7169203331';
  let exporter: InMemorySpanExporter;
  let handle: ReturnType<typeof registerTracing> | undefined;

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    handle = registerTracing({ serviceName: 'test', exporter, batch: false });
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  /** Runs one batch through the consumer and returns the spans of the messages. */
  async function consume(steps: Record<string, Step>, ...messages: Message[]) {
    const { sqs, script, consumer, stop } = setup(steps);
    const activeInHandler: (string | undefined)[] = [];
    const original = script.handler.handle.bind(script.handler);
    script.handler.handle = (message) => {
      activeInHandler.push(trace.getActiveSpan()?.spanContext().spanId);
      return original(message);
    };
    sqs.push(...messages);
    consumer.start();
    await sqs.receivesStarted(2);
    await stop();
    const spans = exporter.getFinishedSpans().filter((span) => span.name.startsWith('process '));
    return { spans, activeInHandler };
  }

  it('handles a message inside a CONSUMER span that continues the context of its attributes', async () => {
    const traced = sqsMessage('A1', 'A', 2, {
      MessageAttributes: {
        correlationId: { DataType: 'String', StringValue: 'correlation-A1' },
        traceparent: {
          DataType: 'String',
          StringValue: `00-${REMOTE_TRACE_ID}-${REMOTE_SPAN_ID}-01`,
        },
      },
    });

    const { spans, activeInHandler } = await consume({}, traced);

    expect(spans).toHaveLength(1);
    const [span] = spans;
    expect(span?.name).toBe(`process ${QUEUE}`);
    expect(span?.kind).toBe(SpanKind.CONSUMER);
    expect(span?.spanContext().traceId).toBe(REMOTE_TRACE_ID);
    expect(span?.parentSpanContext?.spanId).toBe(REMOTE_SPAN_ID);
    expect(activeInHandler).toEqual([span?.spanContext().spanId]);
    expect(span?.attributes).toEqual({
      'messaging.system': 'aws_sqs',
      'messaging.destination.name': QUEUE,
      'messaging.operation.name': 'process',
      'messaging.message.id': 'broker-A1',
      'app.receive_count': 2,
      'app.disposition': 'ACK',
      'app.disposition_reason': 'PROCESSED',
    });
    expect(span?.status.code).toBe(SpanStatusCode.UNSET);
  });

  it('starts a trace for a message without a valid context', async () => {
    const garbage = sqsMessage('A1', 'A', 1, {
      MessageAttributes: { traceparent: { DataType: 'String', StringValue: 'garbage' } },
    });

    const { spans } = await consume({}, sqsMessage('B1', 'B'), garbage);

    expect(spans).toHaveLength(2);
    for (const span of spans) {
      expect(span.parentSpanContext).toBeUndefined();
      expect(span.spanContext().traceId).not.toBe(REMOTE_TRACE_ID);
    }
  });

  it('marks a retry and a dead letter as errors with their reason', async () => {
    const { spans } = await consume(
      {
        A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', detail: 'player-secret-123' },
        B1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-b' },
      },
      sqsMessage('A1', 'A'),
      sqsMessage('B1', 'B'),
    );

    const byMessage = new Map(spans.map((span) => [span.attributes['messaging.message.id'], span]));
    expect(byMessage.get('broker-A1')?.status.code).toBe(SpanStatusCode.ERROR);
    expect(byMessage.get('broker-A1')?.attributes).toMatchObject({
      'app.disposition': 'RETRY',
      'app.disposition_reason': 'LOCK_TIMEOUT',
      'error.type': 'LOCK_TIMEOUT',
    });
    expect(byMessage.get('broker-B1')?.attributes).toMatchObject({
      'app.disposition': 'DEAD_LETTER',
      'app.disposition_reason': 'WALLET_NOT_FOUND',
    });
    expect(JSON.stringify(spans.map((span) => span.attributes))).not.toContain('player-secret');
  });

  it('marks a dead letter that could not be sent as the retry it became', async () => {
    const { sqs, consumer, stop } = setup({
      B1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-b' },
    });
    sqs.fail('SendMessage', Object.assign(new Error('down'), { name: 'TimeoutError' }));
    sqs.push(sqsMessage('B1', 'B'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    const [span] = exporter.getFinishedSpans().filter((span) => span.name.startsWith('process '));
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.attributes).toMatchObject({
      'app.disposition': 'RETRY',
      'app.disposition_reason': 'DEAD_LETTER_SEND_FAILED',
      'error.type': 'DEAD_LETTER_SEND_FAILED',
    });
  });
});
