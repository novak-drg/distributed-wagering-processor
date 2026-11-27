import { InvalidCursorError } from './http-errors.ts';

// A cursor this API issues is at most 87 characters: a 36-character UUID and a safe integer.
const MAX_CURSOR_LENGTH = 128;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const utf8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The opaque cursor that points after `walletVersion` in the ledger of `walletId`: base64url of
 * `{"w":walletId,"v":walletVersion}`. Stable, because a wallet version only grows and ledger
 * entries never change; bound to its wallet, so it cannot page another wallet's ledger.
 */
export function encodeLedgerCursor(walletId: string, walletVersion: number): string {
  if (typeof walletId !== 'string' || walletId === '') {
    throw new Error('walletId must be a non-empty string');
  }
  if (!Number.isSafeInteger(walletVersion) || walletVersion < 0) {
    throw new Error('walletVersion must be a non-negative safe integer');
  }
  return Buffer.from(JSON.stringify({ w: walletId, v: walletVersion })).toString('base64url');
}

/**
 * The wallet version a cursor points after, when the cursor was issued for `walletId` (the path's
 * :walletId). Throws InvalidCursorError for anything else, a cursor of another wallet included.
 */
export function decodeLedgerCursor(cursor: string, walletId: string): number {
  if (cursor.length > MAX_CURSOR_LENGTH || !BASE64URL.test(cursor)) {
    throw new InvalidCursorError();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8.decode(Buffer.from(cursor, 'base64url')));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new InvalidCursorError();
  }
  const { w: wallet, v: version } = parsed as Record<string, unknown>;
  if (
    Object.keys(parsed).length !== 2 ||
    typeof wallet !== 'string' ||
    wallet === '' ||
    wallet !== walletId ||
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 0
  ) {
    throw new InvalidCursorError();
  }
  // Only the exact text this API issues is accepted: Buffer ignores trailing bits, and JSON allows
  // other spellings of the same value ("1.0", "-0", spaces, escapes, another key order).
  if (encodeLedgerCursor(wallet, version) !== cursor) {
    throw new InvalidCursorError();
  }
  return version;
}
