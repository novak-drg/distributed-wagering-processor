import { describe, expect, it } from 'bun:test';
import { isUuid } from './uuid.ts';

const ID = '0192f0c2-7b5a-7c3e-9a1b-2c3d4e5f6a7b';

describe('isUuid', () => {
  it.each([
    ['a v7 id from Bun', Bun.randomUUIDv7()],
    ['a v4 id from crypto', crypto.randomUUID()],
    ['the nil uuid', '00000000-0000-0000-0000-000000000000'],
    ['a lowercase id', ID],
  ])('accepts %s', (_label, value) => {
    expect(isUuid(value)).toBe(true);
  });

  it.each([
    // PostgreSQL would give these back in lowercase, so the id would not survive a round trip.
    ['an uppercase id', ID.toUpperCase()],
    ['an id with one uppercase digit', '0192f0c2-7b5a-7c3e-9a1b-2c3d4e5f6a7B'],
    ['an id with mixed case', '0192F0c2-7b5a-7C3e-9a1b-2c3d4E5f6a7b'],
  ])('rejects %s', (_label, value) => {
    expect(isUuid(value)).toBe(false);
  });

  it.each([
    ['an empty string', ''],
    ['a blank string', '   '],
    ['a word', 'wallet-1'],
    ['an id without hyphens', '0192f0c27b5a7c3e9a1b2c3d4e5f6a7b'],
    ['an id in braces', `{${ID}}`],
    ['an id with a non-hex digit', '0192f0c2-7b5a-7c3e-9a1b-2c3d4e5f6a7g'],
    ['an id one digit short', '0192f0c2-7b5a-7c3e-9a1b-2c3d4e5f6a7'],
    ['an id one digit long', `${ID}0`],
    ['an id with surrounding spaces', ` ${ID} `],
    ['an id followed by a newline', `${ID}\n`],
    ['misplaced hyphens', '0192f0c27-b5a-7c3e-9a1b-2c3d4e5f6a7b'],
  ])('rejects %s', (_label, value) => {
    expect(isUuid(value)).toBe(false);
  });

  // Each of these holds a whole valid id, so only the anchors of the pattern reject them.
  it.each([
    ['a letter before the id', `x${ID}`],
    ['a hex digit before the id', `0${ID}`],
    ['a newline before the id', `\n${ID}`],
    ['a urn prefix', `urn:uuid:${ID}`],
    ['a letter after the id', `${ID}x`],
    ['a suffix after the id', `${ID}-extra`],
    ['two ids in a row', `${ID}${ID}`],
    ['two ids on two lines', `${ID}\n${ID}`],
    ['an id inside a sentence', `wallet ${ID} was found`],
  ])('rejects %s', (_label, value) => {
    expect(isUuid(value)).toBe(false);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['an object', { id: ID }],
    ['an array', [ID]],
  ])('rejects %s', (_label, value) => {
    expect(isUuid(value)).toBe(false);
  });
});
