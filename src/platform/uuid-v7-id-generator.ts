import type { IdGenerator } from '../shared/id-generator.ts';

/**
 * UUID version 7 in canonical lowercase form. Ordered by time, so ids generated in sequence sort
 * in that order (a stable tie-break for rows with the same instant) and primary key inserts land
 * at the end of the B-tree index.
 */
export class UuidV7IdGenerator implements IdGenerator {
  next(): string {
    return Bun.randomUUIDv7();
  }
}
