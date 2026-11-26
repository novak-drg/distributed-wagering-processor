/** The single rule for "no value": not a string, empty, or only whitespace. */
export function isBlank(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '';
}
