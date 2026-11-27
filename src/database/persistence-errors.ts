import { DriverException } from '@mikro-orm/core';
import { PersistenceError } from '../shared/errors.ts';

/** A write or a locking read ran outside TransactionRunner.run. A programming error. */
export class TransactionRequiredError extends Error {
  override readonly name = 'TransactionRequiredError';

  constructor(message = 'this operation must run inside TransactionRunner.run') {
    super(message);
  }
}

/** TransactionRunner.run was called inside another run. There are no nested transactions. */
export class NestedTransactionError extends Error {
  override readonly name = 'NestedTransactionError';

  constructor(message = 'TransactionRunner.run cannot be nested') {
    super(message);
  }
}

// SQLSTATE class 23 is "integrity constraint violation"; our triggers raise 23000 from it.
const INTEGRITY_CONSTRAINT_VIOLATION_CLASS = '23';
const UNIQUE_VIOLATION = '23505';

interface ConstraintErrorFields {
  code?: unknown;
  constraint?: unknown;
}

function fieldsOf(error: unknown): ConstraintErrorFields | undefined {
  return typeof error === 'object' && error !== null ? (error as ConstraintErrorFields) : undefined;
}

/**
 * Name of the constraint an integrity error violated: the `constraint` field PostgreSQL sends with
 * UNIQUE, CHECK and FOREIGN KEY violations and with our triggers (`RAISE ... USING CONSTRAINT`).
 * MikroORM's DriverException copies that field from the `pg` error and PersistenceError keeps it,
 * so all three shapes work.
 */
export function violatedConstraint(error: unknown): string | undefined {
  const fields = fieldsOf(error);
  if (
    typeof fields?.code !== 'string' ||
    !fields.code.startsWith(INTEGRITY_CONSTRAINT_VIOLATION_CLASS)
  ) {
    return undefined;
  }
  const { constraint } = fields;
  return typeof constraint === 'string' && constraint.length > 0 ? constraint : undefined;
}

/** True when `error` is a unique violation (23505) of exactly `constraintName`. */
export function isUniqueViolation(error: unknown, constraintName: string): boolean {
  return fieldsOf(error)?.code === UNIQUE_VIOLATION && violatedConstraint(error) === constraintName;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
// A driver code is an SQLSTATE or a short symbolic name such as ECONNREFUSED.
const DRIVER_CODE = /^[A-Za-z0-9_]{1,64}$/;
// What PostgreSQL sends as a constraint or table name for our schema: a plain identifier.
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]{0,62}$/;
const UNKNOWN_CODE = 'UNKNOWN';

interface RawPgErrorFields {
  name?: unknown;
  severity?: unknown;
  length?: unknown;
  code?: unknown;
}

/**
 * True for the error `pg` raises for a server ErrorResponse that MikroORM did not wrap, as the
 * one a deferred trigger raises at COMMIT. `pg` names that error "error" (lowercase) and sets the
 * severity and the message length it parsed; a socket error such as EPIPE has a code of five
 * letters too, but none of the other three.
 */
function isRawPgError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const { name, severity, length, code } = error as RawPgErrorFields;
  return (
    name === 'error' &&
    typeof severity === 'string' &&
    typeof length === 'number' &&
    typeof code === 'string' &&
    SQLSTATE.test(code)
  );
}

function matching(value: unknown, pattern: RegExp): string | undefined {
  return typeof value === 'string' && pattern.test(value) ? value : undefined;
}

/**
 * A driver error (a MikroORM DriverException, or a raw `pg` server error) as a PersistenceError:
 * code, constraint and table only, without the message, the detail or the original error, which
 * repeat row values. Any other value comes back as it is, the same object.
 */
export function toPersistenceError(error: unknown): unknown {
  if (!(error instanceof DriverException) && !isRawPgError(error)) {
    return error;
  }
  const { code, constraint, table } = error as {
    code?: unknown;
    constraint?: unknown;
    table?: unknown;
  };
  return new PersistenceError({
    code: matching(code, DRIVER_CODE) ?? UNKNOWN_CODE,
    constraint: matching(constraint, IDENTIFIER),
    table: matching(table, IDENTIFIER),
  });
}
