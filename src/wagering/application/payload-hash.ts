import { createHash } from 'node:crypto';
import { isBlank } from '../../shared/blank.ts';
import { canonicalJson } from '../../shared/canonical-json.ts';
import type { Money } from '../../shared/money.ts';
import type { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';

/** Business fields of a transaction request: the only input of the payload hash. */
export interface PayloadHashFields {
  providerId: string;
  externalTransactionId: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: WagerTransactionKind;
  money: Money;
  referenceExternalTransactionId?: string;
}

const REQUIRED_FIELDS = [
  'providerId',
  'externalTransactionId',
  'playerId',
  'walletId',
  'roundId',
  'gameId',
  'kind',
] as const;

/**
 * payloadHash = lowercase hex SHA-256 of the UTF-8 canonical JSON (keys sorted at every level,
 * no whitespace) of exactly: providerId, externalTransactionId, playerId, walletId, roundId,
 * gameId, kind, money as `{ amount, currency }` with the amount normalized to 2 decimal places,
 * and referenceExternalTransactionId only when present.
 *
 * Transport metadata (the Idempotency-Key header, messageId, occurredAt, the message type) never
 * enters, so the same operation hashes the same over HTTP and SQS, and "25" equals "25.00".
 */
export function computePayloadHash(fields: PayloadHashFields): string {
  // A missing field would otherwise be dropped from the canonical JSON and still produce a hash.
  for (const name of REQUIRED_FIELDS) {
    if (isBlank(fields[name])) {
      throw new TypeError(`${name} must not be blank`);
    }
  }
  if (
    fields.referenceExternalTransactionId !== undefined &&
    isBlank(fields.referenceExternalTransactionId)
  ) {
    throw new TypeError('referenceExternalTransactionId must not be blank');
  }

  // Picked one by one so extra properties on the argument can never leak into the hash.
  const business = {
    providerId: fields.providerId,
    externalTransactionId: fields.externalTransactionId,
    playerId: fields.playerId,
    walletId: fields.walletId,
    roundId: fields.roundId,
    gameId: fields.gameId,
    kind: fields.kind,
    money: fields.money.toJSON(),
    referenceExternalTransactionId: fields.referenceExternalTransactionId,
  };
  return createHash('sha256').update(canonicalJson(business), 'utf8').digest('hex');
}
