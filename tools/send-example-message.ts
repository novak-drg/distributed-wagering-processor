import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import {
  SendMessageCommand,
  type SendMessageCommandInput,
  type SQSClient,
} from '@aws-sdk/client-sqs';
import { ConfigError, loadConfig } from '../src/config/env.schema.ts';
import { validate } from '../src/http/validation.ts';
import { QueueUrls } from '../src/messaging/sqs/queue-urls.ts';
import { createSqsClient, SQS_CALL_TIMEOUT_MS } from '../src/messaging/sqs/sqs.client.ts';
import { startTracing, stopTracing } from '../src/observability/tracing/tracing.ts';
import { safeErrorFieldsWithoutStack } from '../src/shared/error-fields.ts';
import { kindRequiresReference } from '../src/wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../src/wagering/domain/wager-transaction-kind.ts';
import {
  WAGER_TRANSACTION_REQUESTED,
  wagerTransactionMessageSchema,
} from '../src/wagering/messaging/wager-transaction-message.schema.ts';

// Sends a WagerTransactionRequested message to the wager queue, as a game provider would.

export const USAGE = `bun run sqs:send-example -- --wallet <walletId> --player <playerId>
  [--kind BET|WIN|LOSS|REFUND|ROLLBACK] [--amount 25.00] [--currency BRL]
  [--provider provider-a] [--external <externalTransactionId>] [--reference <externalTransactionId>]
  [--round round-987] [--game fortune-chimp] [--repeat 1]`;

const MAX_REPEAT = 10;

export interface ExampleArguments {
  readonly walletId: string;
  readonly playerId: string;
  readonly kind: string;
  /** A decimal string, as on the queue: money never travels as a number. */
  readonly amount: string;
  readonly currency: string;
  readonly providerId: string;
  /** A new `demo-<id>` when absent. */
  readonly externalTransactionId?: string;
  readonly referenceExternalTransactionId?: string;
  readonly roundId: string;
  readonly gameId: string;
  /** How many times the same body is sent, 1 to 10. */
  readonly repeat: number;
}

export interface ExampleMessage {
  readonly messageId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly data: {
    readonly providerId: string;
    readonly externalTransactionId: string;
    readonly idempotencyKey: string;
    readonly playerId: string;
    readonly walletId: string;
    readonly roundId: string;
    readonly gameId: string;
    readonly kind: string;
    readonly money: { readonly amount: string; readonly currency: string };
    readonly referenceExternalTransactionId?: string;
  };
}

/** Arguments the tool cannot work with; the message names options and rules, never values. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/**
 * The reference rules of the domain, checked before anything is sent: BET never takes a
 * reference, REFUND and ROLLBACK always do. Other kinds are left to the message check.
 */
function assertReference(kind: string, reference: string | undefined): void {
  const known = Object.values(WagerTransactionKind).find((candidate) => candidate === kind);
  if (known === WagerTransactionKind.Bet && reference !== undefined) {
    throw new UsageError('--reference is not allowed with --kind BET: a BET takes no reference');
  }
  if (known !== undefined && kindRequiresReference(known) && reference === undefined) {
    throw new UsageError(
      `--reference is required with --kind ${known}: REFUND and ROLLBACK name the transaction they reverse`,
    );
  }
}

/**
 * Reads the command line; an unknown option, a missing one, a bad --repeat or a --reference that
 * the kind refuses or needs is a UsageError.
 */
export function parseExampleArguments(args: readonly string[]): ExampleArguments {
  let values: Record<string, string | undefined>;
  try {
    ({ values } = parseArgs({
      args: [...args],
      strict: true,
      options: {
        wallet: { type: 'string' },
        player: { type: 'string' },
        kind: { type: 'string', default: 'BET' },
        amount: { type: 'string', default: '25.00' },
        currency: { type: 'string', default: 'BRL' },
        provider: { type: 'string', default: 'provider-a' },
        external: { type: 'string' },
        reference: { type: 'string' },
        round: { type: 'string', default: 'round-987' },
        game: { type: 'string', default: 'fortune-chimp' },
        repeat: { type: 'string', default: '1' },
      },
    }));
  } catch (error) {
    throw new UsageError(error instanceof Error ? error.message : 'invalid arguments');
  }
  const { wallet, player, repeat = '1' } = values;
  if (wallet === undefined || player === undefined) {
    throw new UsageError('--wallet and --player are required');
  }
  const copies = Number(repeat);
  if (!/^\d+$/.test(repeat) || copies < 1 || copies > MAX_REPEAT) {
    throw new UsageError(`--repeat must be an integer from 1 to ${MAX_REPEAT}`);
  }
  assertReference(values.kind ?? 'BET', values.reference);
  return {
    walletId: wallet,
    playerId: player,
    kind: values.kind ?? 'BET',
    amount: values.amount ?? '25.00',
    currency: values.currency ?? 'BRL',
    providerId: values.provider ?? 'provider-a',
    ...(values.external === undefined ? {} : { externalTransactionId: values.external }),
    ...(values.reference === undefined ? {} : { referenceExternalTransactionId: values.reference }),
    roundId: values.round ?? 'round-987',
    gameId: values.game ?? 'fortune-chimp',
    repeat: copies,
  };
}

/**
 * The message for `args`, with a new messageId from `newId` and occurredAt `now`. The idempotency
 * key follows the pattern {providerId}:{externalTransactionId}.
 */
export function exampleMessage(
  args: ExampleArguments,
  newId: () => string,
  now: Date,
): ExampleMessage {
  const messageId = newId();
  const externalTransactionId = args.externalTransactionId ?? `demo-${newId()}`;
  return {
    messageId,
    type: WAGER_TRANSACTION_REQUESTED,
    occurredAt: now.toISOString(),
    data: {
      providerId: args.providerId,
      externalTransactionId,
      idempotencyKey: `${args.providerId}:${externalTransactionId}`,
      playerId: args.playerId,
      walletId: args.walletId,
      roundId: args.roundId,
      gameId: args.gameId,
      kind: args.kind,
      money: { amount: args.amount, currency: args.currency },
      ...(args.referenceExternalTransactionId === undefined
        ? {}
        : { referenceExternalTransactionId: args.referenceExternalTransactionId }),
    },
  };
}

/** Throws a UsageError naming every field the consumer would refuse, and the rule. */
export function assertValidMessage(message: ExampleMessage): void {
  const result = validate(wagerTransactionMessageSchema, message, 'message');
  if (!result.success) {
    throw new UsageError(
      `the message would be refused: ${result.details.map(({ field, message: rule }) => `${field}: ${rule}`).join('; ')}`,
    );
  }
}

/**
 * One SendMessage per copy: the same body, grouped by wallet. Every copy has a deduplication id of
 * its own (the messageId, then `<messageId>-copy-<n>`), so the broker delivers them all and the
 * inbox is what deduplicates.
 */
export function exampleSends(
  queueUrl: string,
  message: ExampleMessage,
  repeat: number,
  correlationId: string,
): SendMessageCommandInput[] {
  const body = JSON.stringify(message);
  return Array.from({ length: repeat }, (_, index) => ({
    QueueUrl: queueUrl,
    MessageBody: body,
    MessageGroupId: message.data.walletId,
    MessageDeduplicationId:
      index === 0 ? message.messageId : `${message.messageId}-copy-${index + 1}`,
    MessageAttributes: { correlationId: { DataType: 'String', StringValue: correlationId } },
  }));
}

/** What may be printed about a failure: the messages of our own errors, else name and code. */
function failureFields(error: unknown): Record<string, unknown> {
  if (error instanceof UsageError || error instanceof ConfigError) {
    return { reason: error.message };
  }
  return safeErrorFieldsWithoutStack(error);
}

async function main(): Promise<void> {
  let client: SQSClient | undefined;
  try {
    const args = parseExampleArguments(process.argv.slice(2));
    const message = exampleMessage(args, () => Bun.randomUUIDv7(), new Date());
    assertValidMessage(message);
    // On the host this needs the .env file, as the setup script does.
    const config = loadConfig(process.env);
    // With tracing on, the send starts the trace that the consumer continues.
    await startTracing(config);
    client = createSqsClient(config);
    const queueUrl = await new QueueUrls(client).urlOf(config.sqs.wagerQueueName);
    const correlationId = randomUUID();
    for (const input of exampleSends(queueUrl, message, args.repeat, correlationId)) {
      const { MessageId } = await client.send(new SendMessageCommand(input), {
        abortSignal: AbortSignal.timeout(SQS_CALL_TIMEOUT_MS),
      });
      console.log(
        JSON.stringify({
          messageId: message.messageId,
          brokerMessageId: MessageId,
          externalTransactionId: message.data.externalTransactionId,
          correlationId,
        }),
      );
    }
  } catch (error) {
    console.error(JSON.stringify({ msg: 'example message not sent', ...failureFields(error) }));
    if (error instanceof UsageError) {
      console.error(`usage: ${USAGE}`);
    }
    process.exitCode = 1;
  } finally {
    client?.destroy();
    // Flushes the send's span, waiting at most STOP_TRACING_TIMEOUT_MS; does nothing without tracing.
    await stopTracing({
      warn: (fields, message) => console.error(JSON.stringify({ msg: message, ...fields })),
    });
  }
}

if (import.meta.main) {
  await main();
  // With the exit code main set: an export still pending must not keep the tool running.
  process.exit();
}
