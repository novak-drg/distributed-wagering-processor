import { isStorableText } from '../shared/storable-text.ts';

// Defined in shared so the use cases check commands with the same rule before any I/O.
export { isStorableText };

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
