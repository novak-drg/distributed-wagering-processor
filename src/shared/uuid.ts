const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * True for the canonical 8-4-4-4-12 hex form, lowercase only: PostgreSQL gives `uuid` back in
 * lowercase, so an uppercase id would change on the way through the database. Repositories check
 * ids with it before querying a `uuid` column, so a malformed id reads as "not found" instead of a
 * PostgreSQL 22P02 error.
 */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}
