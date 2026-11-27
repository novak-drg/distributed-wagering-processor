/**
 * True for a string PostgreSQL stores and gives back unchanged: well-formed Unicode and no NUL.
 * A lone surrogate becomes U+FFFD on the way to UTF-8, so two different texts would turn into the
 * same stored value; `text` cannot hold U+0000 at all. The empty string is storable: refusing it
 * is a domain rule.
 */
export function isStorableText(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !value.includes('\u0000');
}

/**
 * Throws TypeError unless `value` is a string. A lookup argument that is an object or an array
 * would otherwise reach the ORM as a query operator and match rows it was never meant to.
 */
export function assertTextArgument(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} must be a string`);
  }
}

/**
 * The value for a text column, or an Error when PostgreSQL would not store it unchanged. The
 * message names the column only, never the value.
 */
export function storableTextColumn(value: string, column: string): string {
  if (!isStorableText(value)) {
    throw new Error(`${column} holds a NUL character or a lone surrogate, which cannot be stored`);
  }
  return value;
}
