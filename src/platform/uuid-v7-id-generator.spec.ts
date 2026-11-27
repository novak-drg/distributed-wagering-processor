import { describe, expect, it } from 'bun:test';
import { isUuid } from '../database/uuid.ts';
import { UuidV7IdGenerator } from './uuid-v7-id-generator.ts';

// 8-4-4-4-12 lowercase hex, version nibble 7, RFC 9562 variant (10xx).
const CANONICAL_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('UuidV7IdGenerator', () => {
  const ids = new UuidV7IdGenerator();

  it('returns a version 7 UUID in canonical lowercase form', () => {
    const id = ids.next();

    expect(id).toMatch(CANONICAL_V7);
    expect(id).toBe(id.toLowerCase());
    expect(isUuid(id)).toBe(true);
  });

  it('returns a thousand distinct ids, increasing in the order they were generated', () => {
    const generated = Array.from({ length: 1000 }, () => ids.next());

    expect(new Set(generated).size).toBe(1000);
    for (let index = 1; index < generated.length; index += 1) {
      expect((generated[index] as string) > (generated[index - 1] as string)).toBe(true);
    }
    expect(generated.every((id) => isUuid(id) && CANONICAL_V7.test(id))).toBe(true);
  });
});
