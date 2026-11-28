// Bounded, printable subset: the id is echoed in a response header, sent as a queue message
// attribute, stored in a column and written to every log line.
const CORRELATION_ID_FORMAT = /^[A-Za-z0-9._:-]{1,128}$/;

/** True for a correlation id every channel and the column accept: 1 to 128 characters of `A-Za-z0-9._:-`. */
export function isCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID_FORMAT.test(value);
}
