import { z } from 'zod';
import { IdempotencyKeyRequiredError, RequestValidationError } from '../../http/http-errors.ts';
import {
  EXTERNAL_TEXT_MAX_LENGTH,
  externalTextSchema,
  isBoundedStorableText,
  moneySchema,
  parseWith,
  storableTextSchema,
} from '../../http/validation.ts';
import { isBlank } from '../../shared/blank.ts';
import type { SubmitWagerTransactionCommand } from '../application/apply-wager-transaction.contract.ts';
import { INTERNAL_PROVIDER_ID } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';

export const IDEMPOTENCY_KEY_HEADER = 'Idempotency-Key';

const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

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
 * An idempotency key: 1 to 255 characters, not blank, storable, without the internal prefix and
 * without whitespace at either end. The HTTP parser strips the spaces around a header value, so a
 * key that keeps them could only come through the queue, as a different key for the same operation;
 * refusing it makes both channels accept exactly the same keys.
 */
export const idempotencyKeySchema = storableTextSchema(IDEMPOTENCY_KEY_MAX_LENGTH)
  .refine((key) => isBlank(key) || key.trim() === key, 'must not start or end with whitespace')
  .refine(
    (key) => !key.startsWith(RESERVED_KEY_PREFIX),
    `must not start with "${RESERVED_KEY_PREFIX}"`,
  );

/**
 * The Idempotency-Key header, as every value received (Node's `headersDistinct`; `headers` would
 * join repeated values with ", " into one key). Missing or empty: IdempotencyKeyRequiredError.
 * Repeated, or invalid (too long, blank, not storable, reserved prefix): RequestValidationError.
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
