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
  type QueueDependency,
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
  /** Receives waiting for a batch, the oldest first. */
  private readonly pendingReceives: ((messages: Message[]) => void)[] = [];
  private pollsEnded = false;
  private receives = 0;
  private readonly receiveWaiters: { count: number; resolve: () => void }[] = [];
  private readonly failures = new Map<Operation, unknown[]>();
  // biome-ignore lint/suspicious/noExplicitAny: see Call.input
  private readonly hanging = new Map<Operation, (input: any) => boolean>();

  readonly client = {
    send: (command: { input: unknown }, options?: { abortSignal?: unknown }) =>
      this.send(command, options),
  } as unknown as SQSClient;

  /** One batch for the next receive (or the oldest one waiting). */
  push(...messages: Message[]): void {
    const pending = this.pendingReceives.shift();
    if (pending === undefined) {
      this.batches.push(messages);
      return;
    }
    pending(messages);
  }

  /** Ends every receive waiting with no message; from now on a receive with no batch gets none. */
  endPoll(): void {
    this.pollsEnded = true;
    for (const pending of this.pendingReceives.splice(0)) {
      pending([]);
    }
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
    const batch = this.batches.shift() ?? (this.pollsEnded ? [] : undefined);
    const messages =
      batch ??
      (await new Promise<Message[]>((resolve) => {
        this.pendingReceives.push(resolve);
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

/** A dependency down on CONNECTION, whose probes the test answers one by one. */
function scriptedDependency() {
  const probes: { resolve(): void; reject(error: Error): void }[] = [];
  const asked: string[] = [];
  const dependency: QueueDependency = {
    isDown: (reason) => {
      asked.push(reason);
      return reason === 'CONNECTION';
    },
    probe: () =>
      new Promise<void>((resolve, reject) => {
        probes.push({ resolve, reject });
      }),
  };
  return { dependency, probes, asked };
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
    receivers: 1,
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
      { receivers: 0 },
      { receivers: 11 },
      { receivers: 1.5 },
      { waitTimeSeconds: 21 },
      { waitTimeSeconds: 1.5 },
      { maxReceiveCount: 0 },
      { drainTimeoutMs: -1 },
      { maxFailureDelayMs: Number.NaN },
    ]) {
      expect(() => build(overrides)).toThrow(RangeError);
    }
  });

  it('long polls for one message with the attributes it needs, under a deadline', async () => {
    const { sqs, consumer, stop } = setup({}, { waitTimeSeconds: 3 });

    consumer.start();
    await sqs.receivesStarted(1);
    await stop();

    const [receive] = sqs.of('ReceiveMessage');
    expect(receive?.input).toEqual({
      QueueUrl: urlOf(QUEUE),
      MaxNumberOfMessages: 1,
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

  it('runs its loops side by side, each handling the one message it received', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, consumer, stop } = setup({ A1: a1 }, { receivers: 3 });

    consumer.start();
    await sqs.receivesStarted(3);
    sqs.push(sqsMessage('A1', 'A'));
    await script.reached('A1');
    // A1 waits in its loop; the other two go on receiving and handling.
    sqs.push(sqsMessage('B1', 'B'));
    sqs.push(sqsMessage('C1', 'C'));
    await pollFor(() => sqs.of('DeleteMessage').length === 2);

    expect(script.bodies()).toEqual(['A1', 'B1', 'C1']);
    expect(sqs.of('DeleteMessage').map((call) => call.input.ReceiptHandle)).toEqual([
      'receipt-B1',
      'receipt-C1',
    ]);
    expect(sqs.of('ReceiveMessage').every((call) => call.input.MaxNumberOfMessages === 1)).toBe(
      true,
    );

    a1.resolve(ACK);
    await pollFor(() => sqs.of('DeleteMessage').length === 3);
    await stop();

    expect(sqs.of('DeleteMessage').at(-1)?.input.ReceiptHandle).toBe('receipt-A1');
  });

  it('receives again in a loop only once its message is done', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, consumer, stop } = setup({ A1: a1 });
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await script.reached('A1');
    await turns(5);

    expect(sqs.of('ReceiveMessage')).toHaveLength(1);

    a1.resolve(ACK);
    await sqs.receivesStarted(2);
    await stop();

    expect(sqs.of('DeleteMessage').map((call) => call.input.ReceiptHandle)).toEqual(['receipt-A1']);
  });

  it('backs a retry off by its receive count and goes on receiving', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT', messageId: 'msg-1' },
    });
    sqs.push(sqsMessage('A1', 'A', 3));
    sqs.push(sqsMessage('B1', 'B'));

    consumer.start();
    await sqs.receivesStarted(3);
    await stop();

    expect(script.bodies()).toEqual(['A1', 'B1']);
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([['receipt-A1', 4]]);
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
    sqs.push(sqsMessage('A1', 'A', 5));
    sqs.push(sqsMessage('B1', 'B', 7));

    consumer.start();
    await sqs.receivesStarted(3);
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

  it('backs off a message whose dead letter could not be sent', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-1' },
    });
    sqs.fail('SendMessage', Object.assign(new Error('secret-value'), { name: 'TimeoutError' }));
    sqs.push(sqsMessage('A1', 'A', 3));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies()).toEqual(['A1']);
    expect(sqs.of('DeleteMessage')).toEqual([]);
    // A1 waits a backoff by its receive count, as a retry does.
    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([['receipt-A1', 4]]);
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
    sqs.push(sqsMessage('A1', 'A', 3));
    sqs.push(sqsMessage('B1', 'B', 5));

    consumer.start();
    await sqs.receivesStarted(3);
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

  it('goes on receiving when the delete of an ack fails', async () => {
    const { sqs, script, logger, consumer, stop } = setup();
    sqs.fail('DeleteMessage', new ReceiptHandleIsInvalid({ message: 'expired', $metadata: {} }));
    sqs.push(sqsMessage('A1', 'A'));
    sqs.push(sqsMessage('A2', 'A'));

    consumer.start();
    await sqs.receivesStarted(3);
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
    );
    sqs.push(
      sqsMessage('B1', 'B', 1, {
        Attributes: { ApproximateReceiveCount: 'abc', MessageGroupId: 'B' },
      }),
    );

    consumer.start();
    await sqs.receivesStarted(3);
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

  it('keeps the failure count of each loop', async () => {
    const { sqs, logger, consumer, stop } = setup({}, { receivers: 2 });
    sqs.fail('ReceiveMessage', new Error('first'));
    sqs.fail('ReceiveMessage', new Error('second'));

    consumer.start();
    // Both loops failed once and are receiving again.
    await sqs.receivesStarted(4);
    await stop();

    expect(
      logger.withMessage('worker pass failed').map((line) => line.fields.consecutiveFailures),
    ).toEqual([1, 1]);
  });

  it('waits on stop() for every loop, even after one of them failed', async () => {
    const sqs = new FakeSqs();
    const logger = new CapturingLogger();
    let broken = true;
    // Fails once, on the line of a failed pass: the loop that writes it ends with the error.
    const breaking: ApplicationLogger = {
      debug: (fields, message) => logger.debug(fields, message),
      info: (fields, message) => logger.info(fields, message),
      warn: (fields, message) => {
        if (broken && message === 'worker pass failed') {
          broken = false;
          throw new Error('log down');
        }
        logger.warn(fields, message);
      },
      error: (fields, message) => logger.error(fields, message),
    };
    const consumer = new SqsQueueConsumer(
      sqs.client,
      new QueueUrls(sqs.client),
      scriptedHandler().handler,
      new RecordingMetrics(),
      breaking,
      options({ receivers: 2 }),
    );
    sqs.fail('ReceiveMessage', new Error('first'));

    consumer.start();
    await sqs.receivesStarted(2);
    await turns(5);
    // One loop ended with the error of its log line; the other one still receives.
    expect(broken).toBe(false);
    let settled = false;
    const stopped = consumer.stop().then(() => {
      settled = true;
    });
    await turns(5);

    expect(settled).toBe(false);
    sqs.endPoll();
    await stopped;
    expect(logger.withMessage('worker stopped')).toHaveLength(1);
  });

  it('holds every receive after a retry the dependency calls down, until a probe answers', async () => {
    const { dependency, probes } = scriptedDependency();
    const { sqs, script, logger, consumer, stop } = setup(
      { A1: { action: 'RETRY', reason: 'CONNECTION', messageId: 'msg-1' } },
      { receivers: 2, dependency },
    );
    sqs.push(sqsMessage('A1', 'A', 2));

    consumer.start();
    await script.reached('A1');
    // The other loop's receive was already waiting; it brings a message and handles it.
    sqs.push(sqsMessage('B1', 'B'));
    await pollFor(() => probes.length === 1 && sqs.of('DeleteMessage').length === 1);
    await turns(5);

    // A1 backs off as any retry does; then neither loop receives while the probe fails.
    expect(sqs.of('ChangeMessageVisibility').map(({ input }) => input.VisibilityTimeout)).toEqual([
      2,
    ]);
    expect(sqs.of('ReceiveMessage')).toHaveLength(2);
    expect(logger.withMessage('queue receiving paused').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, reason: 'CONNECTION' },
    ]);
    probes[0]?.reject(new Error('still down'));
    await pollFor(() => probes.length === 2);
    probes[1]?.reject(new Error('still down'));
    await pollFor(() => probes.length === 3);
    await turns(5);
    expect(sqs.of('ReceiveMessage')).toHaveLength(2);

    probes[2]?.resolve();
    await sqs.receivesStarted(4);
    await stop();

    const [resumed, ...others] = logger.withMessage('queue receiving resumed');
    expect(others).toEqual([]);
    expect(resumed?.level).toBe('info');
    expect(resumed?.fields).toEqual({
      worker: 'queue-consumer',
      queue: QUEUE,
      failedProbes: 2,
      pausedMs: expect.any(Number),
    });
    expect(script.bodies()).toEqual(['A1', 'B1']);
    expect(JSON.stringify(logger.lines)).not.toContain('still down');
  });

  it('counts a retry the dependency does not call down as the message attempt, and goes on', async () => {
    const { dependency, probes, asked } = scriptedDependency();
    const { sqs, logger, consumer, stop } = setup(
      { A1: { action: 'RETRY', reason: 'LOCK_TIMEOUT' }, B1: new TypeError('bug') },
      { dependency },
    );
    sqs.push(sqsMessage('A1', 'A'));
    sqs.push(sqsMessage('B1', 'B'));

    consumer.start();
    await sqs.receivesStarted(3);
    await stop();

    expect(asked).toEqual(['LOCK_TIMEOUT', 'UNEXPECTED_ERROR']);
    expect(probes).toEqual([]);
    expect(logger.withMessage('queue receiving paused')).toEqual([]);
  });

  it('probes with a backoff capped by maxFailureDelayMs', async () => {
    const { dependency, probes } = scriptedDependency();
    const original = globalThis.setTimeout;
    const setTimer = spyOn(globalThis, 'setTimeout');
    const delays: unknown[] = [];
    try {
      const { sqs, consumer, stop } = setup(
        { A1: { action: 'RETRY', reason: 'CONNECTION' } },
        { dependency, maxFailureDelayMs: 1_500 },
      );
      // The pauses between probes are recorded and cut to nothing; every other timer runs as is.
      setTimer.mockImplementation(((callback: () => void, ms?: number) => {
        if (ms === 1_000 || ms === 1_500) {
          delays.push(ms);
          return original(callback, 0);
        }
        return original(callback, ms);
      }) as typeof setTimeout);
      sqs.push(sqsMessage('A1', 'A'));

      consumer.start();
      for (const probe of [1, 2, 3]) {
        await pollFor(() => probes.length === probe);
        probes[probe - 1]?.reject(new Error('down'));
      }
      await pollFor(() => probes.length === 4);
      probes[3]?.resolve();
      await sqs.receivesStarted(2);
      await stop();
    } finally {
      setTimer.mockRestore();
    }

    expect(delays).toEqual([1_000, 1_500, 1_500]);
  });

  it('ends a hold of receiving on stop(), with the probe still unanswered', async () => {
    const { dependency, probes } = scriptedDependency();
    const { sqs, logger, consumer } = setup(
      { A1: { action: 'RETRY', reason: 'CONNECTION' } },
      { dependency },
    );
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await pollFor(() => probes.length === 1);
    await consumer.stop();

    expect(sqs.of('ReceiveMessage')).toHaveLength(1);
    expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, finishedInTime: true, released: 0, unfinished: 0 },
    ]);
    probes[0]?.resolve();
    await turns(5);
    expect(logger.withMessage('queue receiving resumed')).toEqual([]);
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
    const b1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup(
      { A1: a1, B1: b1 },
      { drainTimeoutMs: 20, receivers: 2 },
    );
    sqs.hang('ChangeMessageVisibility');
    sqs.push(sqsMessage('A1', 'A'));
    sqs.push(sqsMessage('B1', 'B'));

    consumer.start();
    await script.reached('A1');
    await script.reached('B1');
    await consumer.stop();

    const releases = sqs.of('ChangeMessageVisibility');
    expect(
      releases.map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]).sort(),
    ).toEqual([
      ['receipt-A1', 0],
      ['receipt-B1', 0],
    ]);
    // The release of each loop's message was cut short when stop() ran out of time.
    expect(releases.every(({ abortSignal }) => (abortSignal as AbortSignal).aborted)).toBe(true);
    expect(logger.withMessage('queue call failed').map((line) => line.fields.operation)).toEqual([
      'ChangeMessageVisibility',
      'ChangeMessageVisibility',
    ]);
    expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, finishedInTime: false, released: 0, unfinished: 2 },
    ]);
    a1.resolve(ACK);
    b1.resolve(ACK);
  });

  it('says it did not finish in time when its releases outlast the drain timeout', async () => {
    const { sqs, logger, consumer } = setup({}, { drainTimeoutMs: 20 });
    sqs.hang('ChangeMessageVisibility', (input) => input.VisibilityTimeout === 0);

    consumer.start();
    await sqs.receivesStarted(1);
    // Nothing is being handled: only the release of what the receive brings is left.
    const stopped = consumer.stop();
    sqs.push(sqsMessage('A1', 'A'));
    await stopped;

    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: false,
      released: 1,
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

  it('releases what the receives in progress bring once stopping, without handling it', async () => {
    const { sqs, script, logger, consumer } = setup({}, { receivers: 2 });

    consumer.start();
    await sqs.receivesStarted(2);
    const stopped = consumer.stop();
    sqs.push(sqsMessage('A1', 'A'));
    sqs.push(sqsMessage('B1', 'B'));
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
    expect(sqs.of('ReceiveMessage')).toHaveLength(2);
    expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, finishedInTime: true, released: 2, unfinished: 0 },
    ]);
  });

  it('gives a message back during stop() only once the receives of the other loops ended', async () => {
    const { sqs, logger, consumer } = setup({}, { receivers: 2 });

    consumer.start();
    await sqs.receivesStarted(2);
    const stopped = consumer.stop();
    sqs.push(sqsMessage('A1', 'A'));
    await turns(10);

    // The other loop still polls: released now, A1 could be received by it, and counted, again.
    expect(sqs.of('ChangeMessageVisibility')).toEqual([]);

    sqs.endPoll();
    await stopped;

    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([['receipt-A1', 0]]);
    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({ released: 1 });
  });

  it('lets the message of every loop finish within the drain timeout, then stops them all', async () => {
    const a1 = deferred<Disposition>();
    const b1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup({ A1: a1, B1: b1 }, { receivers: 2 });
    sqs.push(sqsMessage('A1', 'A'));
    sqs.push(sqsMessage('B1', 'B'));

    consumer.start();
    await script.reached('A1');
    await script.reached('B1');
    const stopped = consumer.stop();
    a1.resolve(ACK);
    b1.resolve(ACK);
    await stopped;

    expect(script.bodies()).toEqual(['A1', 'B1']);
    expect(sqs.of('DeleteMessage').map(({ input }) => input.ReceiptHandle)).toEqual([
      'receipt-A1',
      'receipt-B1',
    ]);
    expect(sqs.of('ChangeMessageVisibility')).toEqual([]);
    // No loop received again once stopping.
    expect(sqs.of('ReceiveMessage')).toHaveLength(2);
    expect(logger.withMessage('worker stopped').map((line) => line.fields)).toEqual([
      { worker: 'queue-consumer', queue: QUEUE, finishedInTime: true, released: 0, unfinished: 0 },
    ]);
  });

  it('releases a message still being handled at the drain timeout and drops its late disposition', async () => {
    const a1 = deferred<Disposition>();
    const { sqs, script, logger, consumer } = setup({ A1: a1 }, { drainTimeoutMs: 10 });
    sqs.push(sqsMessage('A1', 'A'));

    consumer.start();
    await script.reached('A1');
    await consumer.stop();

    expect(
      sqs
        .of('ChangeMessageVisibility')
        .map(({ input }) => [input.ReceiptHandle, input.VisibilityTimeout]),
    ).toEqual([['receipt-A1', 0]]);
    expect(logger.withMessage('worker stopped')[0]?.fields).toMatchObject({
      finishedInTime: false,
      released: 0,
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

  /** Runs the messages through the consumer, one receive each, and returns their spans. */
  async function consume(steps: Record<string, Step>, ...messages: Message[]) {
    const { sqs, script, consumer, stop } = setup(steps);
    const activeInHandler: (string | undefined)[] = [];
    const original = script.handler.handle.bind(script.handler);
    script.handler.handle = (message) => {
      activeInHandler.push(trace.getActiveSpan()?.spanContext().spanId);
      return original(message);
    };
    for (const message of messages) {
      sqs.push(message);
    }
    consumer.start();
    await sqs.receivesStarted(messages.length + 1);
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
