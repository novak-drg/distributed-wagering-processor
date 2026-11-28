import { z } from 'zod';
import { IdempotencyKeyRequiredError, RequestValidationError } from '../../http/http-errors.ts';
import {
  externalTextSchema,
  isBoundedStorableText,
  moneySchema,
  parseWith,
  storableTextSchema,
} from '../../http/validation.ts';
import { isBlank } from '../../shared/blank.ts';
import {
  EXTERNAL_TEXT_MAX_LENGTH,
  IDEMPOTENCY_KEY_MAX_LENGTH,
} from '../../shared/storable-text.ts';
import type { SubmitWagerTransactionCommand } from '../application/apply-wager-transaction.contract.ts';
import { INTERNAL_PROVIDER_ID } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

// Prefix of the keys of internal transactions (the wallet opening credit).
const RESERVED_KEY_PREFIX = `${INTERNAL_PROVIDER_ID}:`;

/** OPENING is internal and never accepted from a client. */
const SUBMITTABLE_KINDS = [
  WagerTransactionKind.Bet,
  WagerTransactionKind.Win,
  WagerTransactionKind.Loss,
  WagerTransactionKind.Refund,
  WagerTransactionKind.Rollback,
] as const;

/** Body of POST /wagering/transactions. Unknown fields and null in place of a field are refused. */
export const submitWagerTransactionBodySchema = z.strictObject({
  providerId: externalTextSchema,
  externalTransactionId: externalTextSchema,
  playerId: externalTextSchema,
  // Text from outside like the others; its UUID format is not checked here: an id that is not a
  // UUID reads as an unknown wallet.
  walletId: externalTextSchema,
  roundId: externalTextSchema,
  gameId: externalTextSchema,
  kind: z.enum(SUBMITTABLE_KINDS),
  money: moneySchema,
  referenceExternalTransactionId: externalTextSchema.optional(),
});

export type SubmitWagerTransactionBody = Omit<SubmitWagerTransactionCommand, 'idempotencyKey'>;

/** Parses the body, or throws RequestValidationError. */
export function parseSubmitWagerTransactionBody(body: unknown): SubmitWagerTransactionBody {
  return toSubmitWagerTransactionBody(parseWith(submitWagerTransactionBodySchema, body));
}

/**
 * The command fields of a parsed body, picked one by one: an absent reference stays absent, and
 * anything else on `parsed` (the idempotencyKey of a queue message) is left out.
 */
export function toSubmitWagerTransactionBody(
  parsed: z.output<typeof submitWagerTransactionBodySchema>,
): SubmitWagerTransactionBody {
  const command: SubmitWagerTransactionBody = {
    providerId: parsed.providerId,
    externalTransactionId: parsed.externalTransactionId,
    playerId: parsed.playerId,
    walletId: parsed.walletId,
    roundId: parsed.roundId,
    gameId: parsed.gameId,
    kind: parsed.kind,
    money: parsed.money,
  };
  if (parsed.referenceExternalTransactionId !== undefined) {
    command.referenceExternalTransactionId = parsed.referenceExternalTransactionId;
  }
  return command;
}

/**
 * Space (0x20) to `~` (0x7E), the first and the last not a space: no control character, no tab,
 * nothing outside ASCII.
 */
const PRINTABLE_ASCII_UNPADDED = /^[\x21-\x7E](?:[\x20-\x7E]*[\x21-\x7E])?$/;

/**
 * An idempotency key: 1 to 255 printable ASCII characters, no space at either end, without the
 * internal prefix. The header is read byte by byte (latin1) and a queue body as UTF-8, so a key
 * outside ASCII would be one key on the API and another on the queue; and the HTTP parser strips
 * spaces and tabs at the ends and refuses line breaks, which the queue would keep. A space inside
 * reaches both channels unchanged, so it is accepted, as in `{providerId}:{externalTransactionId}`
 * with a space in the external id. With one rule on both channels, the same operation has the same
 * key on either.
 */
export const idempotencyKeySchema = storableTextSchema(IDEMPOTENCY_KEY_MAX_LENGTH)
  .refine(
    (key) => isBlank(key) || PRINTABLE_ASCII_UNPADDED.test(key),
    'must contain only printable ASCII characters (0x20 to 0x7E), with no space at either end',
  )
  .refine(
    (key) => !key.startsWith(RESERVED_KEY_PREFIX),
    `must not start with "${RESERVED_KEY_PREFIX}"`,
  );

/**
 * The Idempotency-Key header, as every value received (Node's `headersDistinct`; `headers` would
 * join repeated values with ", " into one key). Missing or empty: IdempotencyKeyRequiredError.
 * Repeated, or invalid (too long, blank, outside printable ASCII, reserved prefix):
 * RequestValidationError.
 */
export function parseIdempotencyKey(values: readonly string[] | undefined): string {
  if (values === undefined || values.length === 0 || (values.length === 1 && values[0] === '')) {
    throw new IdempotencyKeyRequiredError();
  }
  const [key] = values;
  if (values.length > 1 || key === undefined) {
    throw new RequestValidationError([
      { field: IDEMPOTENCY_KEY_HEADER, message: 'must be sent once' },
    ]);
  }
  return parseWith(idempotencyKeySchema, key, IDEMPOTENCY_KEY_HEADER);
}

/**
 * True for a :providerId or :externalTransactionId path value that can exist: 1 to 100 characters
 * that PostgreSQL stores unchanged. Anything else answers 404 without a lookup.
 */
export function isValidProviderPathParam(value: unknown): value is string {
  return isBoundedStorableText(value, EXTERNAL_TEXT_MAX_LENGTH);
}
