import { describe, expect, it } from 'bun:test';
import { InvalidCursorError } from './http-errors.ts';
import { decodeLedgerCursor, encodeLedgerCursor } from './ledger-cursor.ts';

const WALLET = '0192f291-27dd-7d3f-8071-5f8685deef37';
const OTHER_WALLET = '0192f291-27dd-7d3f-8071-5f8685deef38';

const encode = (text: string): string => Buffer.from(text).toString('base64url');

describe('ledger cursor', () => {
  it.each([0, 1, 42, 2_147_483_647, Number.MAX_SAFE_INTEGER])('round-trips version %p', (v) => {
    const cursor = encodeLedgerCursor(WALLET, v);
    expect(cursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cursor.length).toBeLessThanOrEqual(128);
    expect(decodeLedgerCursor(cursor, WALLET)).toBe(v);
  });

  it('is base64url of {"w":walletId,"v":version}', () => {
    expect(encodeLedgerCursor(WALLET, 7)).toBe(encode(`{"w":"${WALLET}","v":7}`));
  });

  it('is at most 87 characters for a UUID wallet, under the 128 limit', () => {
    expect(encodeLedgerCursor(WALLET, Number.MAX_SAFE_INTEGER)).toHaveLength(87);
  });

  it.each([-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1])('refuses to encode %p', (version) => {
    expect(() => encodeLedgerCursor(WALLET, version)).toThrow(Error);
  });

  it('refuses to encode an empty wallet id', () => {
    expect(() => encodeLedgerCursor('', 1)).toThrow(Error);
  });

  it('refuses a cursor issued for another wallet', () => {
    const cursor = encodeLedgerCursor(OTHER_WALLET, 3);
    expect(decodeLedgerCursor(cursor, OTHER_WALLET)).toBe(3);
    expect(() => decodeLedgerCursor(cursor, WALLET)).toThrow(InvalidCursorError);
    expect(() => decodeLedgerCursor(cursor, WALLET.toUpperCase())).toThrow(InvalidCursorError);
  });

  it('accepts a valid cursor of exactly 128 characters and refuses one just over it', () => {
    // {"w":"<82 chars>","v":1} is 96 bytes: 128 base64url characters.
    const longest = 'w'.repeat(82);
    const atLimit = encodeLedgerCursor(longest, 1);
    expect(atLimit).toHaveLength(128);
    expect(decodeLedgerCursor(atLimit, longest)).toBe(1);

    const overLimit = 'w'.repeat(83);
    const tooLong = encodeLedgerCursor(overLimit, 1);
    expect(tooLong.length).toBeGreaterThan(128);
    expect(() => decodeLedgerCursor(tooLong, overLimit)).toThrow(InvalidCursorError);
  });

  it.each([
    ['empty', ''],
    ['longer than 128 characters', 'A'.repeat(129)],
    ['a character outside base64url', `${encode(`{"w":"${WALLET}","v":1}`)}=`],
    ['standard base64 alphabet', '+/+/'],
    ['a space', 'eyJ2Ijox fQ'],
    ['invalid JSON', encode('{"v":')],
    ['not UTF-8', Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url')],
    ['an array', encode('[1]')],
    ['null', encode('null')],
    ['a bare number', encode('5')],
    ['the version only', encode('{"v":1}')],
    ['the wallet only', encode(`{"w":"${WALLET}"}`)],
    ['another key', encode(`{"w":"${WALLET}","x":1}`)],
    ['an extra key', encode(`{"w":"${WALLET}","v":1,"x":2}`)],
    ['a wallet that is not text', encode('{"w":7,"v":1}')],
    ['a wallet that is null', encode('{"w":null,"v":1}')],
    ['an empty wallet', encode('{"w":"","v":1}')],
    ['another wallet', encode(`{"w":"${OTHER_WALLET}","v":1}`)],
    ['a string version', encode(`{"w":"${WALLET}","v":"1"}`)],
    ['a negative version', encode(`{"w":"${WALLET}","v":-1}`)],
    ['a fractional version', encode(`{"w":"${WALLET}","v":1.5}`)],
    ['an unsafe integer', encode(`{"w":"${WALLET}","v":9007199254740993}`)],
    ['a non-canonical spelling', encode(`{ "w": "${WALLET}", "v": 1 }`)],
    ['another key order', encode(`{"v":1,"w":"${WALLET}"}`)],
    ['a non-canonical number', encode(`{"w":"${WALLET}","v":1.0}`)],
    ['trailing bits', `${encode(`{"w":"${WALLET}","v":1}`).slice(0, -1)}1`],
  ])('refuses a cursor with %s', (_, cursor) => {
    expect(() => decodeLedgerCursor(cursor, WALLET)).toThrow(InvalidCursorError);
  });
});
