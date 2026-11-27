import type {
  MessageAttributeValue,
  SendMessageBatchRequestEntry,
  SQSClient,
} from '@aws-sdk/client-sqs';
import {
  type Attributes,
  type Context,
  context,
  propagation,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  type TextMapGetter,
  type Tracer,
  trace,
} from '@opentelemetry/api';

/** Looked up on every use, so a registration made after this module loaded is the one used. */
const tracer = (): Tracer => trace.getTracer('wagering.sqs');

/** SQS accepts at most 10 attributes per message. */
export const MAX_MESSAGE_ATTRIBUTES = 10;

/** The attribute names a consumer asks for to continue the producer's trace. */
export const TRACE_CONTEXT_ATTRIBUTE_NAMES = ['traceparent', 'tracestate'] as const;

type MessageAttributes = Record<string, MessageAttributeValue>;

const TRACE_CONTEXT_NAMES: ReadonlySet<string> = new Set(TRACE_CONTEXT_ATTRIBUTE_NAMES);

/** The calls that start a trace of their own when there is none. */
const SEND_OPERATIONS: ReadonlySet<string> = new Set(['SendMessage', 'SendMessageBatch']);

// What SQS accepts as a queue name; anything else is not used as part of a span name.
const QUEUE_NAME = /^[A-Za-z0-9_-]{1,80}(?:\.fifo)?$/;
const OPERATION_NAME = /^[A-Za-z]{1,64}$/;
const ERROR_NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

type Injected =
  /** The attributes with the context in them. */
  | { readonly outcome: 'INJECTED'; readonly attributes: MessageAttributes }
  /** No context to write: nothing is traced. */
  | { readonly outcome: 'NONE' }
  /** Left out: the message would pass the attribute limit. */
  | { readonly outcome: 'DROPPED' };

/** The trace context of `ctx` as message attributes: traceparent, and tracestate when set. */
function traceContextAttributes(ctx: Context): MessageAttributes {
  const carrier: Record<string, string> = {};
  propagation.inject(ctx, carrier);
  const attributes: MessageAttributes = {};
  for (const name of TRACE_CONTEXT_ATTRIBUTE_NAMES) {
    const value = carrier[name];
    if (value !== undefined && value !== '') {
      attributes[name] = { DataType: 'String', StringValue: value };
    }
  }
  return attributes;
}

function inject(attributes: MessageAttributes | undefined, ctx: Context): Injected {
  const added = traceContextAttributes(ctx);
  const addedCount = Object.keys(added).length;
  if (addedCount === 0) {
    return { outcome: 'NONE' };
  }
  // A trace context already there is replaced, never kept next to the new one.
  const kept = Object.fromEntries(
    Object.entries(attributes ?? {}).filter(([name]) => !TRACE_CONTEXT_NAMES.has(name)),
  );
  if (Object.keys(kept).length + addedCount > MAX_MESSAGE_ATTRIBUTES) {
    return { outcome: 'DROPPED' };
  }
  return { outcome: 'INJECTED', attributes: { ...kept, ...added } };
}

/**
 * `attributes` plus the current trace context (traceparent, and tracestate when there is one),
 * unless that would take the message past the SQS limit; then `attributes` unchanged.
 */
export function withTraceContext(attributes: MessageAttributes | undefined): MessageAttributes {
  const injected = inject(attributes, context.active());
  return injected.outcome === 'INJECTED' ? injected.attributes : { ...attributes };
}

const attributeGetter: TextMapGetter<MessageAttributes | undefined> = {
  keys: (carrier) => (carrier === undefined ? [] : Object.keys(carrier)),
  get: (carrier, key) => {
    const value =
      carrier !== undefined && Object.hasOwn(carrier, key) ? carrier[key]?.StringValue : undefined;
    return typeof value === 'string' ? value : undefined;
  },
};

/** The context a producer wrote into the attributes; the root context when there is none valid. */
export function traceContextOf(attributes: MessageAttributes | undefined): Context {
  return propagation.extract(ROOT_CONTEXT, attributes, attributeGetter);
}

/** The fields of a command input this module reads or rewrites. */
interface TracedInput {
  readonly QueueUrl?: unknown;
  readonly QueueName?: unknown;
  readonly MessageAttributes?: MessageAttributes;
  readonly Entries?: readonly SendMessageBatchRequestEntry[];
}

/** The queue of a call: the last segment of its QueueUrl, or its QueueName. */
function queueNameOf(input: TracedInput): string | undefined {
  const candidate =
    typeof input.QueueUrl === 'string'
      ? input.QueueUrl.replace(/\/+$/, '').split('/').pop()
      : input.QueueName;
  return typeof candidate === 'string' && QUEUE_NAME.test(candidate) ? candidate : undefined;
}

function operationOf(commandName: string | undefined): string {
  const operation = (commandName ?? '').replace(/Command$/, '');
  return OPERATION_NAME.test(operation) ? operation : 'Unknown';
}

/** A span's error.type: the error's name (QueueDoesNotExist, TimeoutError...), never the message. */
export function errorTypeOf(error: unknown): string {
  const name = error instanceof Error ? error.name : undefined;
  return name !== undefined && ERROR_NAME.test(name) ? name : 'Error';
}

/**
 * A copy of a send's input with the trace context in every message, without touching the
 * caller's object; `dropped` when a message had no room for it.
 */
function injectIntoSend(
  operation: string,
  input: TracedInput,
  ctx: Context,
): { readonly input: TracedInput; readonly dropped: boolean } {
  if (operation === 'SendMessage') {
    const injected = inject(input.MessageAttributes, ctx);
    return {
      input:
        injected.outcome === 'INJECTED'
          ? { ...input, MessageAttributes: injected.attributes }
          : input,
      dropped: injected.outcome === 'DROPPED',
    };
  }
  if (input.Entries === undefined) {
    return { input, dropped: false };
  }
  let dropped = false;
  const entries = input.Entries.map((entry) => {
    const injected = inject(entry.MessageAttributes, ctx);
    dropped ||= injected.outcome === 'DROPPED';
    return injected.outcome === 'INJECTED'
      ? { ...entry, MessageAttributes: injected.attributes }
      : entry;
  });
  return { input: { ...input, Entries: entries }, dropped };
}

/**
 * Traces the calls of this client. A send (SendMessage, SendMessageBatch) always gets a PRODUCER
 * span, a new trace when there is none, and every message carries that span's context in its
 * attributes. Any other call gets a CLIENT span only inside an existing trace, so idle polls make
 * no spans.
 */
export function addSqsTracing(client: SQSClient): void {
  client.middlewareStack.add(
    (next, handlerContext) => async (args) => {
      const operation = operationOf(handlerContext.commandName);
      const isSend = SEND_OPERATIONS.has(operation);
      const parent = context.active();
      if (!isSend && trace.getSpan(parent) === undefined) {
        return next(args);
      }
      const input = args.input as TracedInput;
      const queue = queueNameOf(input);
      const attributes: Attributes = {
        'messaging.system': 'aws_sqs',
        'messaging.operation.name': operation,
      };
      if (queue !== undefined) {
        attributes['messaging.destination.name'] = queue;
      }
      if (operation === 'SendMessageBatch' && input.Entries !== undefined) {
        attributes['messaging.batch.message_count'] = input.Entries.length;
      }
      const span = tracer().startSpan(
        queue === undefined ? operation : `${operation} ${queue}`,
        { kind: isSend ? SpanKind.PRODUCER : SpanKind.CLIENT, attributes },
        parent,
      );
      const active = trace.setSpan(parent, span);
      try {
        let traced = input;
        if (isSend) {
          const injected = injectIntoSend(operation, input, active);
          traced = injected.input;
          if (injected.dropped) {
            span.setAttribute('messaging.trace_context_dropped', true);
          }
        }
        return await context.with(active, () =>
          next({ ...args, input: traced as typeof args.input }),
        );
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.setAttribute('error.type', errorTypeOf(error));
        throw error;
      } finally {
        span.end();
      }
    },
    { step: 'initialize', name: 'tracingMiddleware' },
  );
}
