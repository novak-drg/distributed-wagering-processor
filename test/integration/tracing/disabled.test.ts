import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { type Message, SendMessageCommand } from '@aws-sdk/client-sqs';
import { context, propagation, trace } from '@opentelemetry/api';
import { buildMikroOrmOptions } from '../../../src/database/mikro-orm.config.ts';
import { createSqsClient } from '../../../src/messaging/sqs/sqs.client.ts';
import {
  type ApiContext,
  bet,
  expectEveryWalletConsistent,
  expectNoSensitiveLogs,
  openWalletViaApi,
  secretAmounts,
  submit,
} from '../api/support.ts';
import { waitUntilEmpty } from '../consumer/support.ts';
import { pollUntil } from '../support/poll.ts';
import { newTraceparent } from '../support/tracing.ts';
import { wagerMessage } from '../support/wager-messages.ts';
import {
  createWorld,
  linesWith,
  startWorkersApp,
  type World,
  waitForStatus,
  waitUntilOutboxPublished,
} from '../workers/support.ts';

// The default configuration: no OTLP endpoint, and no tracer provider in the process. The
// application then works as it did before tracing existed: no hook, no middleware, no trace field
// in a line, no trace context added to a message, even when a caller sends one.

setDefaultTimeout(60_000);

let world: World;
let ctx: ApiContext;

beforeAll(async () => {
  world = await createWorld();
  try {
    ctx = await startWorkersApp(world);
  } catch (error) {
    await world.close();
    throw error;
  }
});

afterAll(async () => {
  try {
    await ctx?.close();
  } finally {
    await world?.close();
  }
});

describe('tracing off', () => {
  it('is the default configuration, and the process has no tracer provider', () => {
    expect(world.config.tracing).toEqual({ enabled: false });
    const probe = trace.getTracer('probe').startSpan('probe');
    expect(probe.isRecording()).toBe(false);
    expect(probe.spanContext().traceId).toBe('0'.repeat(32));
    probe.end();
    const carrier: Record<string, string> = {};
    propagation.inject(context.active(), carrier);
    expect(carrier).toEqual({});
  });

  it('builds the ORM without the statement hook and the SQS client without the middleware', () => {
    expect(buildMikroOrmOptions(world.config).onCreateConnection).toBeUndefined();
    const client = createSqsClient(world.config);
    try {
      expect(
        client.middlewareStack.identify().filter((name) => name.startsWith('tracingMiddleware')),
      ).toEqual([]);
    } finally {
      client.destroy();
    }
  });

  it('answers a request that carries a traceparent as before, and adds none to the answer', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    secretAmounts(ctx, '75.00');

    const response = await submit(ctx, bet(ctx, wallet, '25.00'), {
      traceparent: newTraceparent().header,
    });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ status: 'PROCESSED' });
    expect(response.headers.get('traceparent')).toBeNull();
    expect(response.headers.get('traceresponse')).toBeNull();
  });

  it('applies a message that carries a traceparent as before', async () => {
    const wallet = await openWalletViaApi(ctx, '100.00');
    const message = wagerMessage(wallet);
    world.secretTexts.add(message.data.idempotencyKey);
    world.secretAmounts.add(message.data.money.amount);

    await world.queues.client.send(
      new SendMessageCommand({
        QueueUrl: world.queues.urls.queue,
        MessageBody: JSON.stringify(message),
        MessageGroupId: wallet.id,
        MessageDeduplicationId: randomUUID(),
        MessageAttributes: {
          traceparent: { DataType: 'String', StringValue: newTraceparent().header },
        },
      }),
    );

    expect(await waitForStatus(ctx, message, 'PROCESSED')).toMatchObject({ walletId: wallet.id });
    await waitUntilEmpty(world.queues, 'queue');
    expect(
      linesWith(ctx, 'queue message handled', { messageId: message.messageId }).map(
        (line) => line.disposition,
      ),
    ).toEqual(['ACK']);
  });

  it('publishes the events with their own attributes only', async () => {
    await waitUntilOutboxPublished(world.db);
    const events: Message[] = [];
    await pollUntil(
      'the events queue drained',
      async () => {
        const received = await world.queues.receive('events', { maxMessages: 10 });
        for (const message of received) {
          events.push(message);
          await world.queues.deleteMessage('events', message);
        }
        if (received.length > 0) {
          return undefined;
        }
        const { visible, notVisible } = await world.queues.counts('events');
        return visible === 0 && notVisible === 0 ? true : undefined;
      },
      { timeoutMs: 20_000, intervalMs: 10 },
    );

    expect(events.length).toBeGreaterThanOrEqual(4);
    for (const event of events) {
      expect(Object.keys(event.MessageAttributes ?? {}).sort()).toEqual([
        'correlationId',
        'eventType',
      ]);
    }
  });

  it('writes no trace field in any line', () => {
    expect(ctx.logs.records.length).toBeGreaterThan(0);
    expect(ctx.logs.records.filter((record) => 'traceId' in record || 'spanId' in record)).toEqual(
      [],
    );
  });

  it('logged nothing sensitive and left every wallet consistent', async () => {
    expect(expectNoSensitiveLogs(ctx)).toBeGreaterThan(0);
    expect(await expectEveryWalletConsistent(ctx)).toBe(2);
  });
});
