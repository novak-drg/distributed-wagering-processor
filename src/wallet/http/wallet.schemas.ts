import { z } from 'zod';
import { InvalidCursorError } from '../../http/http-errors.ts';
import { decodeLedgerCursor } from '../../http/ledger-cursor.ts';
import { externalTextSchema, moneySchema, parseWith } from '../../http/validation.ts';
import type { LedgerPageRequest, OpenWalletCommand } from '../application/wallet.contract.ts';

export const DEFAULT_LEDGER_LIMIT = 50;
export const MAX_LEDGER_LIMIT = 200;

const LIMIT_RULE = `must be a whole number from 1 to ${MAX_LEDGER_LIMIT}`;

// The form of a stored wallet id: a canonical UUID in lowercase, as PostgreSQL returns it and as the
// repositories accept it. This layer may not import the database's own check.
const WALLET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * True for a :walletId path value a wallet can have. Anything else answers 404 before the query is
 * read, so the path decides first.
 */
export function isWalletIdPathParam(value: unknown): value is string {
  return typeof value === 'string' && WALLET_ID.test(value);
}

/** Body of POST /wallets. Unknown fields are refused. */
export const openWalletBodySchema = z.strictObject({
  playerId: externalTextSchema,
  initialBalance: moneySchema,
});

/** Parses the body, or throws RequestValidationError. */
export function parseOpenWalletBody(body: unknown): OpenWalletCommand {
  const parsed = parseWith(openWalletBodySchema, body);
  return { playerId: parsed.playerId, initialBalance: parsed.initialBalance };
}

// A repeated parameter arrives as an array and fails the string check. The cursor is checked
// after the shape, on its own, so that any bad cursor answers INVALID_CURSOR.
const ledgerQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^[1-9]\d{0,2}$/, LIMIT_RULE)
    .transform(Number)
    .refine((limit) => limit <= MAX_LEDGER_LIMIT, LIMIT_RULE)
    .optional(),
  cursor: z.unknown().optional(),
});

/**
 * Query of GET /wallets/:walletId/ledger: `limit` (1 to 200, default 50) and the opaque `cursor`.
 * Throws RequestValidationError, or InvalidCursorError for a cursor this API did not issue for
 * `walletId` (the path's :walletId).
 */
export function parseLedgerQuery(query: unknown, walletId: string): LedgerPageRequest {
  const parsed = parseWith(ledgerQuerySchema, query, 'query');
  const request: LedgerPageRequest = { limit: parsed.limit ?? DEFAULT_LEDGER_LIMIT };
  if (parsed.cursor !== undefined) {
    if (typeof parsed.cursor !== 'string') {
      throw new InvalidCursorError();
    }
    request.afterWalletVersion = decodeLedgerCursor(parsed.cursor, walletId);
  }
  return request;
}
