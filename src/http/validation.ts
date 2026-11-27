import { z } from 'zod';
import { isStorableText } from '../database/storable-text.ts';
import { isBlank } from '../shared/blank.ts';
import { InvalidMoneyError } from '../shared/errors.ts';
import { Money } from '../shared/money.ts';
import type { ErrorDetail } from './error-body.ts';
import { RequestValidationError } from './http-errors.ts';

/** Longest text that comes from outside (provider, player, round, game and external ids). */
export const EXTERNAL_TEXT_MAX_LENGTH = 100;

// An unknown key is echoed as the field name only when it looks like a field name: the key is
// client input, and an arbitrary one could be long or hold anything.
const SAFE_KEY = /^[A-Za-z0-9_.-]{1,100}$/;

/** The fields of an issue that describe the broken rule; the received value is never read. */
interface IssueShape {
  readonly code?: string;
  readonly path?: readonly PropertyKey[];
  readonly expected?: unknown;
  readonly origin?: unknown;
  readonly minimum?: unknown;
  readonly maximum?: unknown;
  readonly values?: readonly unknown[];
  readonly keys?: readonly string[];
}

const TYPE_NAMES: Readonly<Record<string, string>> = {
  string: 'a string',
  number: 'a number',
  object: 'an object',
  array: 'an array',
  boolean: 'a boolean',
};

function characters(count: unknown): string {
  return count === 1 ? '1 character' : `${String(count)} characters`;
}

/** A message written by us from the kind of problem. `missing`: the field was absent. */
function describeIssue(issue: IssueShape, missing: boolean): string {
  switch (issue.code) {
    case 'invalid_type':
      if (missing) {
        return 'is required';
      }
      return `must be ${TYPE_NAMES[String(issue.expected)] ?? 'of another type'}`;
    case 'too_small':
      return issue.origin === 'string'
        ? `must have at least ${characters(issue.minimum)}`
        : `must be at least ${String(issue.minimum)}`;
    case 'too_big':
      return issue.origin === 'string'
        ? `must have at most ${characters(issue.maximum)}`
        : `must be at most ${String(issue.maximum)}`;
    case 'invalid_value':
      if (missing) {
        return 'is required';
      }
      return `must be one of: ${(issue.values ?? []).map(String).join(', ')}`;
    case 'unrecognized_keys':
      return 'is not an allowed field';
    case 'invalid_format':
      return 'has an invalid format';
    default:
      return 'is invalid';
  }
}

function fieldOf(path: readonly PropertyKey[] | undefined, root: string): string {
  return path === undefined || path.length === 0 ? root : path.map(String).join('.');
}

function toDetails(issue: IssueShape & { message: string }, root: string): ErrorDetail[] {
  if (issue.code !== 'unrecognized_keys') {
    return [{ field: fieldOf(issue.path, root), message: issue.message }];
  }
  return (issue.keys ?? []).map((key) =>
    SAFE_KEY.test(key)
      ? { field: fieldOf([...(issue.path ?? []), key], root), message: 'is not an allowed field' }
      : { field: fieldOf(issue.path, root), message: 'has a field that is not allowed' },
  );
}

export type ValidationResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly details: readonly ErrorDetail[] };

/**
 * Like parseWith, without throwing: the details name the field and the rule, never the value.
 * Messages for built-in checks are written here; custom checks carry their own message, written by
 * us too.
 */
export function validate<T extends z.ZodType>(
  schema: T,
  value: unknown,
  root = 'body',
): ValidationResult<z.output<T>> {
  const result = schema.safeParse(value, {
    error: (issue) => describeIssue(issue, issue.input === undefined),
  });
  if (result.success) {
    return { success: true, data: result.data };
  }
  return {
    success: false,
    details: result.error.issues.flatMap((issue) => toDetails(issue, root)),
  };
}

/** Parses `value` with `schema`, or throws RequestValidationError with the details of validate. */
export function parseWith<T extends z.ZodType>(
  schema: T,
  value: unknown,
  root = 'body',
): z.output<T> {
  const result = validate(schema, value, root);
  if (result.success) {
    return result.data;
  }
  throw new RequestValidationError(result.details);
}

/**
 * Details for a ZodError that did not go through parseWith. Its messages may be zod's defaults, so
 * they are rebuilt from the kind of problem; a custom message is not trusted.
 */
export function zodErrorDetails(error: z.core.$ZodError, root = 'body'): ErrorDetail[] {
  return error.issues.flatMap((issue) =>
    toDetails({ ...issue, message: describeIssue(issue, false) }, root),
  );
}

/** True for a string PostgreSQL stores unchanged, with 1 to `maxLength` characters. */
export function isBoundedStorableText(value: unknown, maxLength: number): value is string {
  return isStorableText(value) && value.length >= 1 && value.length <= maxLength;
}

/** Text that is not blank and that PostgreSQL stores unchanged, with 1 to `maxLength` characters. */
export function storableTextSchema(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !isBlank(value), 'must not be blank')
    .refine(isStorableText, 'must not contain a NUL character or a lone surrogate');
}

/** An id or label that comes from outside: providerId, externalTransactionId, playerId and so on. */
export const externalTextSchema = storableTextSchema(EXTERNAL_TEXT_MAX_LENGTH);

/** `{ amount, currency }` with no other field, parsed by Money.from. */
export const moneySchema = z
  .strictObject({ amount: z.string(), currency: z.string() })
  .transform((props, context) => {
    try {
      return Money.from(props);
    } catch (error) {
      if (error instanceof InvalidMoneyError) {
        // The domain message names the rule, never the value.
        context.addIssue({ code: 'custom', message: error.message });
        return z.NEVER;
      }
      throw error;
    }
  });
