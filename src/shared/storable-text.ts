/**
 * Longest text that comes from outside (provider, player, round, game and external ids): their
 * columns are varchar(100).
 */
export const EXTERNAL_TEXT_MAX_LENGTH = 100;

/** Longest idempotency key: the column is varchar(255). */
export const IDEMPOTENCY_KEY_MAX_LENGTH = 255;

/**
 * True for a string PostgreSQL stores and gives back unchanged: well-formed Unicode and no NUL.
 * A lone surrogate becomes U+FFFD on the way to UTF-8, so two different texts would turn into the
 * same stored value; `text` cannot hold U+0000 at all. The empty string is storable: refusing it
 * is a domain rule.
 */
export function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000');
}
