import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  type MessageAttributeValue,
  ReceiveMessageCommand,
  SendMessageBatchCommand,
  type SendMessageBatchCommandInput,
  SendMessageCommand,
  SQSClient,
  type SQSClientConfig,
} from '@aws-sdk/client-sqs';
import { ROOT_CONTEXT, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, type ReadableSpan } from '@opentelemetry/sdk-trace';
import { registerTracing } from '../../observability/tracing/tracing-sdk.ts';
import {
  addSqsTracing,
  MAX_MESSAGE_ATTRIBUTES,
  TRACE_CONTEXT_ATTRIBUTE_NAMES,
  traceContextOf,
  withTraceContext,
} from './sqs-tracing.ts';

const QUEUE_URL = 'http://sqs.local/000000000000/wager-events.fifo';
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;
const SECRET = 'player-secret-123';

const text = (value: string): MessageAttributeValue => ({ DataType: 'String', StringValue: value });

/** Everything of a span a backend would show, as text. */
function spanText(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    events: span.events,
    status: span.status,
    links: span.links,
  });
}

interface SentRequest {
  readonly operation: string;
  // biome-ignore lint/suspicious/noExplicitAny: the JSON body of several operations, read by the tests
  readonly body: any;
}

/** A real SQSClient whose requests stop at a handler that records them and answers success. */
function fakeClient() {
  const requests: SentRequest[] = [];
  const requestHandler = {
    handle: async (request: { headers: Record<string, string>; body?: unknown }) => {
      const raw =
        typeof request.body === 'string'
          ? request.body
          : new TextDecoder().decode(request.body as Uint8Array);
      const body = JSON.parse(raw);
      const operation = String(request.headers['x-amz-target']).replace('AmazonSQS.', '');
      requests.push({ operation, body });
      const output =
        operation === 'SendMessage'
          ? {
              MessageId: 'broker-1',
              MD5OfMessageBody: createHash('md5').update(body.MessageBody).digest('hex'),
            }
          : operation === 'ReceiveMessage'
            ? { Messages: [] }
            : { Successful: [], Failed: [] };
      return {
        response: {
          statusCode: 200,
          headers: { 'content-type': 'application/x-amz-json-1.0' },
          body: new TextEncoder().encode(JSON.stringify(output)),
        },
      };
    },
  };
  const client = new SQSClient({
    region: 'us-east-1',
    endpoint: 'http://sqs.local',
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    requestHandler: requestHandler as unknown as SQSClientConfig['requestHandler'],
  });
  addSqsTracing(client);
  return { client, requests };
}

describe('sqs tracing', () => {
  let exporter: InMemorySpanExporter;
  let handle: ReturnType<typeof registerTracing> | undefined;
  const tracer = () => trace.getTracer('test');

  beforeEach(() => {
    exporter = new InMemorySpanExporter();
    handle = registerTracing({ serviceName: 'test', exporter, batch: false });
  });

  afterEach(async () => {
    await handle?.shutdown();
    handle = undefined;
  });

  describe('withTraceContext', () => {
    it('gives the attributes back unchanged outside a trace', () => {
      const attributes = { correlationId: text('corr-1') };

      expect(withTraceContext(attributes)).toEqual(attributes);
      expect(withTraceContext(undefined)).toEqual({});
    });

    it('adds the traceparent of the active span and keeps the other attributes', () => {
      const attributes = { correlationId: text('corr-1') };

      const { result, traceId, spanId } = tracer().startActiveSpan('send', (span) => {
        span.end();
        return { result: withTraceContext(attributes), ...span.spanContext() };
      });

      expect(result.correlationId).toEqual(text('corr-1'));
      expect(result.traceparent).toEqual(text(`00-${traceId}-${spanId}-01`));
      expect(attributes).toEqual({ correlationId: text('corr-1') });
    });

    it('replaces a stale trace context instead of keeping both', () => {
      const attributes = {
        traceparent: text('00-00000000000000000000000000000001-0000000000000001-01'),
        tracestate: text('stale=1'),
      };

      const result = tracer().startActiveSpan('send', (span) => {
        span.end();
        return withTraceContext(attributes);
      });

      expect(Object.keys(result)).toEqual(['traceparent']);
      expect(result.traceparent?.StringValue).toMatch(TRACEPARENT);
    });

    it('adds nothing when the context would take the message past the SQS limit', () => {
      const nine = Object.fromEntries(
        Array.from({ length: 9 }, (_, index) => [`a${index}`, text(`v${index}`)]),
      );
      const parent = traceContextOf({
        traceparent: text('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'),
        tracestate: text('vendor=1'),
      });

      const withState = tracer().startActiveSpan('send', {}, parent, (span) => {
        span.end();
        return withTraceContext(nine);
      });
      const withoutState = tracer().startActiveSpan('send', (span) => {
        span.end();
        return withTraceContext(nine);
      });

      expect(MAX_MESSAGE_ATTRIBUTES).toBe(10);
      expect(withState).toEqual(nine);
      expect(Object.keys(withoutState)).toHaveLength(10);
      expect(withoutState.traceparent?.StringValue).toMatch(TRACEPARENT);
    });
  });

  describe('traceContextOf', () => {
    it('is the root context for attributes without a context or with garbage', () => {
      expect(traceContextOf(undefined)).toBe(ROOT_CONTEXT);
      expect(traceContextOf({ correlationId: text('corr-1') })).toBe(ROOT_CONTEXT);
      for (const garbage of [
        'garbage',
        '00-00000000000000000000000000000000-0000000000000000-01',
        '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01\nx',
        '',
      ]) {
        expect(trace.getSpanContext(traceContextOf({ traceparent: text(garbage) }))).toBe(
          undefined,
        );
      }
      expect(
        trace.getSpanContext(
          traceContextOf({ traceparent: { DataType: 'Number', StringListValues: ['1'] } }),
        ),
      ).toBe(undefined);
    });

    it('is the remote context a producer wrote', () => {
      const parent = trace.getSpanContext(
        traceContextOf({
          traceparent: text('00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'),
        }),
      );

      expect(parent).toMatchObject({
        traceId: '0af7651916cd43dd8448eb211c80319c',
        spanId: 'b7ad6b7169203331',
        isRemote: true,
      });
    });

    it('reads back what withTraceContext wrote', () => {
      const { attributes, spanContext } = tracer().startActiveSpan('send', (span) => {
        span.end();
        return { attributes: withTraceContext(undefined), spanContext: span.spanContext() };
      });

      expect(trace.getSpanContext(traceContextOf(attributes))).toMatchObject({
        traceId: spanContext.traceId,
        spanId: spanContext.spanId,
      });
    });
  });

  describe('addSqsTracing', () => {
    it('makes a SendMessageBatch a root PRODUCER span and puts its context in every entry, leaving the input alone', async () => {
      const { client, requests } = fakeClient();
      const input: SendMessageBatchCommandInput = {
        QueueUrl: QUEUE_URL,
        Entries: [
          {
            Id: 'e1',
            MessageBody: JSON.stringify({ playerId: SECRET }),
            MessageAttributes: { eventType: text('X'), correlationId: text('corr-1') },
          },
          { Id: 'e2', MessageBody: 'two' },
        ],
      };
      const before = structuredClone(input);

      await client.send(new SendMessageBatchCommand(input));

      expect(input).toEqual(before);
      const [span] = exporter.getFinishedSpans();
      expect(exporter.getFinishedSpans()).toHaveLength(1);
      expect(span?.name).toBe('SendMessageBatch wager-events.fifo');
      expect(span?.kind).toBe(SpanKind.PRODUCER);
      expect(span?.parentSpanContext).toBeUndefined();
      expect(span?.attributes).toEqual({
        'messaging.system': 'aws_sqs',
        'messaging.operation.name': 'SendMessageBatch',
        'messaging.destination.name': 'wager-events.fifo',
        'messaging.batch.message_count': 2,
      });
      const { traceId, spanId } = span?.spanContext() ?? { traceId: '', spanId: '' };
      const [first, second] = requests[0]?.body.Entries ?? [];
      expect(first.MessageAttributes).toEqual({
        eventType: text('X'),
        correlationId: text('corr-1'),
        traceparent: text(`00-${traceId}-${spanId}-01`),
      });
      expect(second.MessageAttributes).toEqual({ traceparent: text(`00-${traceId}-${spanId}-01`) });
      expect(spanText(span as ReadableSpan)).not.toContain(SECRET);
    });

    it('makes a SendMessage inside a trace a child span and sends its context', async () => {
      const { client, requests } = fakeClient();

      const parent = await tracer().startActiveSpan('process', async (process) => {
        await client.send(
          new SendMessageCommand({
            QueueUrl: 'http://sqs.local/000000000000/wager-transactions-dlq.fifo',
            MessageBody: SECRET,
            MessageAttributes: { correlationId: text('corr-1') },
          }),
        );
        process.end();
        return process.spanContext();
      });

      const send = exporter.getFinishedSpans().find((span) => span.name !== 'process');
      expect(send?.name).toBe('SendMessage wager-transactions-dlq.fifo');
      expect(send?.kind).toBe(SpanKind.PRODUCER);
      expect(send?.parentSpanContext?.spanId).toBe(parent.spanId);
      expect(send?.spanContext().traceId).toBe(parent.traceId);
      const sent = requests[0]?.body.MessageAttributes;
      expect(sent.correlationId).toEqual(text('corr-1'));
      expect(sent.traceparent.StringValue).toBe(
        `00-${parent.traceId}-${send?.spanContext().spanId}-01`,
      );
      expect(spanText(send as ReadableSpan)).not.toContain(SECRET);
    });

    it('marks a send whose message has no room for the context', async () => {
      const { client, requests } = fakeClient();
      const ten = Object.fromEntries(
        Array.from({ length: 10 }, (_, index) => [`a${index}`, text(`v${index}`)]),
      );

      await client.send(
        new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: 'x', MessageAttributes: ten }),
      );

      expect(Object.keys(requests[0]?.body.MessageAttributes)).toHaveLength(10);
      expect(requests[0]?.body.MessageAttributes.traceparent).toBeUndefined();
      expect(exporter.getFinishedSpans()[0]?.attributes['messaging.trace_context_dropped']).toBe(
        true,
      );
    });

    it('makes no span for a receive outside a trace, and a CLIENT child inside one', async () => {
      const { client } = fakeClient();

      await client.send(new ReceiveMessageCommand({ QueueUrl: QUEUE_URL }));
      expect(exporter.getFinishedSpans()).toEqual([]);

      await tracer().startActiveSpan('process', async (process) => {
        await client.send(new ReceiveMessageCommand({ QueueUrl: QUEUE_URL }));
        process.end();
      });

      const receive = exporter.getFinishedSpans().find((span) => span.name !== 'process');
      expect(receive?.name).toBe('ReceiveMessage wager-events.fifo');
      expect(receive?.kind).toBe(SpanKind.CLIENT);
      expect(receive?.parentSpanContext).toBeDefined();
    });

    it('marks a failed call with the error name, never its message', async () => {
      const client = new SQSClient({
        region: 'us-east-1',
        endpoint: 'http://sqs.local',
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
        requestHandler: {
          handle: async () => {
            throw Object.assign(new Error(`connection refused for ${SECRET}`), {
              name: 'NetworkingError',
            });
          },
        } as unknown as SQSClientConfig['requestHandler'],
        maxAttempts: 1,
      });
      addSqsTracing(client);

      await expect(
        client.send(new SendMessageCommand({ QueueUrl: QUEUE_URL, MessageBody: 'x' })),
      ).rejects.toThrow();

      const [span] = exporter.getFinishedSpans();
      expect(span?.status).toEqual({ code: SpanStatusCode.ERROR });
      expect(span?.attributes['error.type']).toBe('NetworkingError');
      expect(spanText(span as ReadableSpan)).not.toContain(SECRET);
    });

    it('asks consumers for both trace context attributes', () => {
      expect(TRACE_CONTEXT_ATTRIBUTE_NAMES).toEqual(['traceparent', 'tracestate']);
    });
  });
});
