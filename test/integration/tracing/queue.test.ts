import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import {
  DeleteMessageBatchCommand,
  type Message,
  type MessageAttributeValue,
  SendMessageCommand,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { ReadableSpan } from '@opentelemetry/sdk-trace';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import {
  type ApiContext,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  secretAmounts,
  submit,
  type WalletView,
} from '../api/support.ts';
import { receiveAll, waitUntilEmpty } from '../consumer/support.ts';
import { markGeneratedAmounts, markGeneratedTexts, newId } from '../support/fixtures.ts';
import { pollUntil } from '../support/poll.ts';
import {
  childrenOf,
  findSpanLeaks,
  installTestTracing,
  namesOf,
  newTraceparent,
  parentSpanIdOf,
  parseTraceparent,
  rootsOf,
  spanIdOf,
  spansOfTrace,
  type TestTracing,
  tracedConfig,
  traceIdOf,
} from '../support/tracing.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createWorld,
  linesWith,
  sendWager,
  startWorkersApp,
  type World,
  waitUntilOutboxPublished,
} from '../workers/support.ts';

// The application with its workers and tracing on, over a database and three queues of its own:
// a consumed message continues the trace its producer wrote in the message attributes, a dead
// letter carries that trace on, and every publication of the outbox is a trace of its own.

/** The statements of a BET applied from the queue, in order. */
const CONSUMED_BET_STATEMENTS = [
  'START',
  'SELECT',
  'INSERT inbox_messages',
  'SELECT wager_transactions',
  'SELECT wallets',
  'SELECT wager_transactions',
  'SELECT wager_transactions',
  'INSERT wager_transactions',
  'UPDATE wallets',
  'INSERT wallet_ledger_entries',
  'INSERT system_ledger_entries',
  'INSERT outbox_messages',
  'UPDATE inbox_messages',
  'COMMIT',
];

// Every wait below has a deadline of its own, of up to 20 s.
setDefaultTimeout(60_000);

let tracing: TestTracing;
let world: World;
let ctx: ApiContext;
/** A client of the test with tracing on, as the example tool builds it. */
let tracedSender: SQSClient;
/** Texts no span may hold beyond those of the logs: wallet ids and message bodies. */
const spanOnlySecrets = new Set<string>();

beforeAll(async () => {
  tracing = installTestTracing();
  try {
    world = await createWorld();
    const config = tracedConfig({ DATABASE_NAME: world.db.name, ...world.queues.env });
    tracedSender = createSqsClient(config);
    ctx = await startWorkersApp({ ...world, config });
  } catch (error) {
    try {
      await world?.close();
    } finally {
      await tracing.uninstall();
    }
    throw error;
  }
});

afterAll(async () => {
  try {
    await ctx?.close();
  } finally {
    try {
      tracedSender?.destroy();
      await world?.close();
    } finally {
      await tracing?.uninstall();
    }
  }
});

function queueName(): string {
  return world.queues.names.queue;
}

/** The CONSUMER span of the message with this broker id. */
function processSpanOf(brokerMessageId: string): Promise<ReadableSpan> {
  return tracing.waitForSpan(
    `the process span of ${brokerMessageId}`,
    (span) =>
      span.kind === SpanKind.CONSUMER &&
      span.attributes['messaging.message.id'] === brokerMessageId,
  );
}

function spanById(traceId: string, spanId: string | undefined): ReadableSpan | undefined {
  return tracing.spans().find((span) => traceIdOf(span) === traceId && spanIdOf(span) === spanId);
}

/** A wager message for `wallet`, with its key, amount and body kept as secrets. */
function wagerBody(wallet: Pick<WalletView, 'id' | 'playerId'>): {
  body: string;
  messageId: string;
} {
  const message = wagerMessage(wallet);
  world.secretTexts.add(message.data.idempotencyKey);
  world.secretTexts.add(wallet.playerId);
  world.secretAmounts.add(message.data.money.amount);
  markGeneratedTexts(message.data.idempotencyKey, wallet.playerId);
  markGeneratedAmounts(message.data.money.amount);
  const body = JSON.stringify(message);
  spanOnlySecrets.add(body);
  return { body, messageId: message.messageId };
}

/** Sends to the wager queue with exactly these attributes; resolves with the broker's id. */
async function sendWith(
  client: SQSClient,
  wallet: Pick<WalletView, 'id'>,
  body: string,
  attributes: Record<string, MessageAttributeValue>,
): Promise<string> {
  const { MessageId } = await client.send(
    new SendMessageCommand({
      QueueUrl: world.queues.urls.queue,
      MessageBody: body,
      MessageGroupId: wallet.id,
      MessageDeduplicationId: randomUUID(),
      MessageAttributes: attributes,
    }),
  );
  if (MessageId === undefined) {
    throw new Error('SendMessage returned no MessageId');
  }
  return MessageId;
}

function text(value: string): MessageAttributeValue {
  return { DataType: 'String', StringValue: value };
}

/** A wallet of 100.00 over HTTP, its id kept out of every span. A BET of 25.00 leaves 75.00. */
async function openWallet(): Promise<WalletView> {
  const wallet = await openWalletViaApi(ctx, '100.00');
  spanOnlySecrets.add(wallet.id);
  secretAmounts(ctx, '75.00');
  return wallet;
}

/** The consumer's handling of one message: its span, attributes and children as asserted. */
function expectProcessed(span: ReadableSpan, brokerMessageId: string): void {
  expect(span.name).toBe(`process ${queueName()}`);
  expect(span.attributes).toEqual({
    'messaging.system': 'aws_sqs',
    'messaging.destination.name': queueName(),
    'messaging.operation.name': 'process',
    'messaging.message.id': brokerMessageId,
    'app.receive_count': 1,
    'app.disposition': 'ACK',
    'app.disposition_reason': 'PROCESSED',
  });
  expect(span.status.code).toBe(SpanStatusCode.UNSET);
  const children = childrenOf(tracing.spans(), span);
  expect(namesOf(children)).toEqual(['db transaction', `DeleteMessage ${queueName()}`]);
  const [transaction, deletion] = children as [ReadableSpan, ReadableSpan];
  expect(namesOf(childrenOf(tracing.spans(), transaction))).toEqual(CONSUMED_BET_STATEMENTS);
  expect(deletion.kind).toBe(SpanKind.CLIENT);
  expect(deletion.attributes).toEqual({
    'messaging.system': 'aws_sqs',
    'messaging.operation.name': 'DeleteMessage',
    'messaging.destination.name': queueName(),
  });
}

describe('a message sent by a client with tracing on', () => {
  it('starts at the SendMessage span, which the consumer continues', async () => {
    const wallet = await openWallet();
    const { body, messageId } = wagerBody(wallet);
    const correlationId = `traced-send-${newId()}`;

    const brokerMessageId = await sendWith(tracedSender, wallet, body, {
      correlationId: text(correlationId),
    });

    const consumed = await processSpanOf(brokerMessageId);
    const send = spanById(traceIdOf(consumed), parentSpanIdOf(consumed));
    expect(send?.name).toBe(`SendMessage ${queueName()}`);
    expect(send?.kind).toBe(SpanKind.PRODUCER);
    expect(send?.parentSpanContext).toBeUndefined();
    expect(send?.attributes).toEqual({
      'messaging.system': 'aws_sqs',
      'messaging.operation.name': 'SendMessage',
      'messaging.destination.name': queueName(),
    });
    expect(consumed.parentSpanContext?.isRemote).toBe(true);
    expectProcessed(consumed, brokerMessageId);

    // The lines of the message carry the trace and the consumer's span.
    const ids = { traceId: traceIdOf(consumed), spanId: spanIdOf(consumed) };
    expect(linesWith(ctx, 'queue message handled', { brokerMessageId })).toEqual([
      expect.objectContaining({ ...ids, correlationId, disposition: 'ACK' }),
    ]);
    expect(linesWith(ctx, 'wager transaction handled', { messageId })).toEqual([
      expect.objectContaining({ ...ids, correlationId, status: 'PROCESSED' }),
    ]);
  });
});

describe('a message whose producer wrote a traceparent', () => {
  it('is handled in a CONSUMER span, child of that context', async () => {
    const wallet = await openWallet();
    const { body } = wagerBody(wallet);
    const producer = newTraceparent();

    const brokerMessageId = await sendWith(world.queues.client, wallet, body, {
      correlationId: text(`producer-${newId()}`),
      traceparent: text(producer.header),
    });

    const consumed = await processSpanOf(brokerMessageId);
    expect(traceIdOf(consumed)).toBe(producer.traceId);
    expect(consumed.parentSpanContext).toMatchObject({ spanId: producer.spanId, isRemote: true });
    expectProcessed(consumed, brokerMessageId);
  });
});

describe('a message without a trace context', () => {
  it('is the root of a trace of its own', async () => {
    const wallet = await openWallet();
    const { message, brokerMessageId } = await sendWager(world, wallet);
    spanOnlySecrets.add(JSON.stringify(message));

    const consumed = await processSpanOf(brokerMessageId);
    expect(consumed.parentSpanContext).toBeUndefined();
    expect(rootsOf(spansOfTrace(tracing.spans(), traceIdOf(consumed)))).toEqual([consumed]);
    expectProcessed(consumed, brokerMessageId);
  });
});

describe('a message for a wallet that does not exist', () => {
  it('is dead-lettered with the trace of its handling in the copy', async () => {
    const missing = { id: newId(), playerId: `player-${newId()}` };
    const { message, brokerMessageId } = await sendWager(world, missing);
    spanOnlySecrets.add(missing.id);
    spanOnlySecrets.add(JSON.stringify(message));

    const consumed = await processSpanOf(brokerMessageId);
    // Taken off the DLQ first, so the file ends with it empty whatever fails below.
    const [copy] = await receiveAll(world.queues, 'dlq', 1);
    if (copy !== undefined) {
      await world.queues.deleteMessage('dlq', copy);
    }

    expect(consumed.attributes).toMatchObject({
      'app.disposition': 'DEAD_LETTER',
      'app.disposition_reason': 'WALLET_NOT_FOUND',
      'error.type': 'WALLET_NOT_FOUND',
    });
    expect(consumed.status).toEqual({ code: SpanStatusCode.ERROR });
    const children = childrenOf(tracing.spans(), consumed);
    // The first use of the DLQ looks its URL up, inside the trace.
    expect(namesOf(children)).toEqual([
      'db transaction',
      `GetQueueUrl ${world.queues.names.dlq}`,
      `SendMessage ${world.queues.names.dlq}`,
      `DeleteMessage ${queueName()}`,
    ]);
    const [, lookup, deadLetterSend] = children as [ReadableSpan, ReadableSpan, ReadableSpan];
    expect(lookup.kind).toBe(SpanKind.CLIENT);
    expect(deadLetterSend.kind).toBe(SpanKind.PRODUCER);

    const attributes = copy?.MessageAttributes ?? {};
    expect(parseTraceparent(attributes.traceparent?.StringValue)).toMatchObject({
      traceId: traceIdOf(consumed),
      spanId: spanIdOf(deadLetterSend),
    });
    expect(attributes.deadLetterReason?.StringValue).toBe('WALLET_NOT_FOUND');
    expect(attributes.sourceMessageId?.StringValue).toBe(brokerMessageId);
    expect(Object.keys(attributes).sort()).toEqual([
      'correlationId',
      'deadLetterReason',
      'deadLetteredAt',
      'receiveCount',
      'sourceMessageId',
      'sourceQueue',
      'traceparent',
    ]);
  });
});

/** Receives and deletes until the events queue is empty; every message with all its attributes. */
async function drainEventMessages(): Promise<Message[]> {
  const messages: Message[] = [];
  await pollUntil(
    'the events queue drained',
    async () => {
      const received = await world.queues.receive('events', { maxMessages: 10 });
      if (received.length > 0) {
        messages.push(...received);
        const { Failed } = await world.queues.client.send(
          new DeleteMessageBatchCommand({
            QueueUrl: world.queues.urls.events,
            Entries: received.map((message, index) => ({
              Id: String(index),
              ReceiptHandle: message.ReceiptHandle,
            })),
          }),
        );
        expect(Failed ?? []).toEqual([]);
        return undefined;
      }
      const { visible, notVisible } = await world.queues.counts('events');
      return visible === 0 && notVisible === 0 ? true : undefined;
    },
    { timeoutMs: 20_000, intervalMs: 10 },
  );
  return messages;
}

describe('the outbox publication', () => {
  it('is a trace of its own per batch, tied to the request by the correlation id', async () => {
    const wallet = await openWallet();
    const caller = newTraceparent();
    const correlationId = `outbox-${newId()}`;
    const response = await submit(ctx, bet(ctx, wallet, '25.00'), {
      traceparent: caller.header,
      'x-correlation-id': correlationId,
    });
    expect(response.status).toBe(200);

    await waitUntilOutboxPublished(world.db);
    const events = await drainEventMessages();

    const batches = tracing
      .spans()
      .filter((span) => span.name === `SendMessageBatch ${world.queues.names.events}`);
    expect(batches.length).toBeGreaterThan(0);
    for (const batch of batches) {
      expect(batch.kind).toBe(SpanKind.PRODUCER);
      expect(batch.parentSpanContext).toBeUndefined();
      expect(spansOfTrace(tracing.spans(), traceIdOf(batch))).toEqual([batch]);
      expect(batch.attributes).toEqual({
        'messaging.system': 'aws_sqs',
        'messaging.operation.name': 'SendMessageBatch',
        'messaging.destination.name': world.queues.names.events,
        'messaging.batch.message_count': expect.any(Number),
      });
    }
    const batchOf = new Map(batches.map((batch) => [spanIdOf(batch), batch]));
    const sentPerBatch = new Map<string, number>();
    for (const event of events) {
      const attributes = event.MessageAttributes ?? {};
      expect(Object.keys(attributes).sort()).toEqual(['correlationId', 'eventType', 'traceparent']);
      const body = JSON.parse(event.Body ?? '{}') as Record<string, unknown>;
      expect(attributes.eventType?.StringValue).toBe(String(body.eventType));
      expect(attributes.correlationId?.StringValue).toBe(String(body.correlationId));
      const context = parseTraceparent(attributes.traceparent?.StringValue);
      const batch = batchOf.get(context?.spanId ?? '');
      expect(batch === undefined ? undefined : traceIdOf(batch)).toBe(context?.traceId);
      sentPerBatch.set(context?.spanId ?? '', (sentPerBatch.get(context?.spanId ?? '') ?? 0) + 1);
    }
    for (const batch of batches) {
      expect(sentPerBatch.get(spanIdOf(batch))).toBe(
        Number(batch.attributes['messaging.batch.message_count']),
      );
    }

    // The request's events: published under a trace that is not the request's, with its id.
    const ofRequest = events.filter(
      (event) => event.MessageAttributes?.correlationId?.StringValue === correlationId,
    );
    expect(ofRequest.map((event) => event.MessageAttributes?.eventType?.StringValue)).toEqual([
      'WagerTransactionProcessed',
      'WalletBalanceChanged',
    ]);
    for (const event of ofRequest) {
      const context = parseTraceparent(event.MessageAttributes?.traceparent?.StringValue);
      expect(context?.traceId).not.toBe(caller.traceId);
    }
    expect(linesWith(ctx, 'request completed', { correlationId })).toEqual([
      expect.objectContaining({ traceId: caller.traceId }),
    ]);
  });
});

/** Transactions committed in the file's database so far, as PostgreSQL counts them. */
async function commits(): Promise<number> {
  const [row] = await world.db.sql<{ commits: string }>(
    'SELECT xact_commit::text AS commits FROM pg_stat_database WHERE datname = current_database()',
  );
  return Number(row?.commits);
}

describe('the whole file, once the system is quiet', () => {
  it('recorded only traces that start at a request, a consumed message or a send', async () => {
    await waitUntilEmpty(world.queues, 'queue');
    await waitUntilEmpty(world.queues, 'dlq');
    await waitUntilEmpty(world.queues, 'events');
    await waitUntilOutboxPublished(world.db);
    const recorded = tracing.spans().length;
    // The workers keep polling: wait for dozens of their idle transactions to commit. Every read
    // of the count is a transaction too, so the reads, the first one included, are left out.
    const start = await commits();
    let reads = 1;
    await pollUntil(
      '30 more commits of the workers',
      async () => {
        const now = await commits();
        reads += 1;
        return now - start - reads >= 30 ? true : undefined;
      },
      { timeoutMs: 20_000, intervalMs: 50 },
    );

    const spans = tracing.spans();
    expect(spans).toHaveLength(recorded);
    const roots = rootsOf(spans);
    const allowed = (root: ReadableSpan): boolean =>
      root.kind === SpanKind.SERVER ||
      (root.kind === SpanKind.CONSUMER && root.name === `process ${queueName()}`) ||
      (root.kind === SpanKind.PRODUCER && /^SendMessage(?:Batch)? /.test(root.name));
    expect(roots.filter((root) => !allowed(root)).map((root) => root.name)).toEqual([]);
    expect(new Set(roots.map((root) => root.kind))).toEqual(
      new Set([SpanKind.SERVER, SpanKind.CONSUMER, SpanKind.PRODUCER]),
    );
    // One root per trace.
    expect(new Set(roots.map(traceIdOf)).size).toBe(roots.length);
    expect(new Set(spans.map(traceIdOf)).size).toBe(roots.length);
    expect(spans.filter((span) => /^ReceiveMessage/.test(span.name))).toEqual([]);
  });

  it('logged the trace only inside spans', () => {
    const recorded = new Set(tracing.spans().map((span) => `${traceIdOf(span)}/${spanIdOf(span)}`));
    const traced = ctx.logs.records.filter((record) => record.traceId !== undefined);
    expect(
      traced.filter(
        (record) => !recorded.has(`${String(record.traceId)}/${String(record.spanId)}`),
      ),
    ).toEqual([]);
    // Written by the workers outside any span.
    for (const message of ['workers started', 'outbox batch published']) {
      const lines = linesWith(ctx, message);
      expect(lines.length).toBeGreaterThan(0);
      expect(lines.filter((line) => 'traceId' in line || 'spanId' in line)).toEqual([]);
    }
  });

  it('logged nothing sensitive and left every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(4);
  });

  it('holds no player id, amount, balance, key, wallet id, body or statement text', () => {
    const spans = tracing.spans();
    expect(spans.length).toBeGreaterThan(50);
    const leaks = findSpanLeaks(spans, {
      texts: new Set([...world.secretTexts, ...spanOnlySecrets]),
      amounts: world.secretAmounts,
    });
    expect(leaks.map((leak) => `${leak.reason} in: ${leak.line}`)).toEqual([]);
  });
});
