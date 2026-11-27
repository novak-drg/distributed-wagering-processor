import { PersistenceError, TransientFailureError } from './errors.ts';

// A code worth logging is a short token: ours, a SQLSTATE, a Node code or an AWS SDK error code.
const LOGGABLE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

/** `code`, or the `Code` of an AWS SDK error, when it is a short token. */
function loggableCode(error: Error): string | undefined {
  const { code, Code } = error as { code?: unknown; Code?: unknown };
  const candidate = code ?? Code;
  return typeof candidate === 'string' && LOGGABLE_CODE.test(candidate) ? candidate : undefined;
}

/**
 * The stack without the header the runtime writes first: `${name}: ${message}`, or just the name
 * or the message when the other is empty. The name may have changed after the stack was written,
 * so a header that ends with the message on the first line counts too. Unchanged when the stack
 * starts otherwise.
 */
function withoutHeader(error: Error, stack: string): string {
  for (const header of [String(error), `${error.name}: ${error.message}`]) {
    if (header !== '' && stack.startsWith(header)) {
      return stack.slice(header.length);
    }
  }
  const at = error.message === '' ? -1 : stack.indexOf(error.message);
  const prefix = at < 0 ? '' : stack.slice(0, at);
  if (at >= 0 && !prefix.includes('\n') && (at === 0 || prefix.endsWith(': '))) {
    return stack.slice(at + error.message.length);
  }
  return stack;
}

/**
 * The frames of the stack only: once the header is gone, the lines that start with "at " once
 * indented. The message comes first in the stack and may span several lines, some of which may
 * start with "at " themselves, so no other line is kept.
 */
function stackFrames(error: Error): string | undefined {
  if (typeof error.stack !== 'string') {
    return undefined;
  }
  const frames = withoutHeader(error, error.stack)
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '));
  return frames.length === 0 ? undefined : frames.join('\n');
}

/**
 * What may be logged about an error: its name, the stack frames only, its code when that is a short
 * token, and the reason and constraint our own errors carry. Never the message, the detail or the
 * cause, which may repeat input values. Something thrown that is not an Error is named by its type.
 */
export function safeErrorFields(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { errorName: typeof error };
  }
  const fields: Record<string, unknown> = { errorName: error.name };
  const code = loggableCode(error);
  if (code !== undefined) {
    fields.code = code;
  }
  if (error instanceof TransientFailureError) {
    fields.reason = error.reason;
  }
  if (error instanceof PersistenceError && error.constraint !== undefined) {
    fields.constraint = error.constraint;
  }
  const stack = stackFrames(error);
  if (stack !== undefined) {
    fields.stack = stack;
  }
  return fields;
}
