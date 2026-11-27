import { describe, expect, it } from 'bun:test';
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
import { getCorrelationId } from '../../observability/logging/request-context.ts';
import type { ApplicationLogger, LogFields } from '../../shared/application-logger.ts';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../shared/metrics.ts';
import type {
  Disposition,
  QueueMessage,
  QueueMessageHandler,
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
      MessageAttributeNames: ['correlationId'],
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
        value: expect.any(Number),
        labels: { disposition: 'ACK' },
      },
    ]);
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

  it('keeps a message whose dead letter could not be sent and releases the rest of its group', async () => {
    const { sqs, script, metrics, logger, consumer, stop } = setup({
      A1: { action: 'DEAD_LETTER', reason: 'WALLET_NOT_FOUND', messageId: 'msg-1' },
    });
    sqs.fail('SendMessage', Object.assign(new Error('secret-value'), { name: 'TimeoutError' }));
    sqs.push(sqsMessage('A1', 'A'), sqsMessage('A2', 'A'));

    consumer.start();
    await sqs.receivesStarted(2);
    await stop();

    expect(script.bodies()).toEqual(['A1']);
    expect(sqs.of('DeleteMessage')).toEqual([]);
    expect(sqs.of('ChangeMessageVisibility').map(({ input }) => input.ReceiptHandle)).toEqual([
      'receipt-A2',
    ]);
    expect(metrics.increments).toEqual([]);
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
    const { sqs, logger, consumer, stop } = setup({ A1: new TypeError('secret-value') });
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
    expect(JSON.stringify(logger.lines)).not.toContain('secret-value');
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
    expect(a1?.correlationId).toMatch(UUID);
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
