/**
 * Deterministic JSON: object keys sorted (default Array#sort order) at every level, array order
 * kept, no whitespace, properties whose value is `undefined` omitted. Accepts only strings,
 * booleans, null, finite numbers, arrays and plain objects; anything else throws a TypeError, so
 * values without one obvious JSON form (Date, Map, class instances) can never be hashed silently.
 */
export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

// `ancestors` holds the containers on the current path, to reject cycles. A container is removed
// once serialized, so the same object may still appear twice side by side.
function serialize(value: unknown, ancestors: Set<object>): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new TypeError('canonicalJson: numbers must be finite');
    }
    return JSON.stringify(value);
  }
  if (!Array.isArray(value) && !isPlainObject(value)) {
    throw new TypeError(
      'canonicalJson: expected a string, boolean, null, finite number, array or plain object',
    );
  }
  if (ancestors.has(value)) {
    throw new TypeError('canonicalJson: circular structure');
  }
  ancestors.add(value);
  const json = Array.isArray(value)
    ? serializeArray(value, ancestors)
    : serializeObject(value, ancestors);
  ancestors.delete(value);
  return json;
}

function serializeArray(array: readonly unknown[], ancestors: Set<object>): string {
  const items: string[] = [];
  // Index loop instead of map(), so a hole in a sparse array reaches serialize() as undefined
  // and is rejected instead of being skipped.
  for (let i = 0; i < array.length; i++) {
    items.push(serialize(array[i], ancestors));
  }
  return `[${items.join(',')}]`;
}

function serializeObject(object: Record<string, unknown>, ancestors: Set<object>): string {
  const members: string[] = [];
  for (const key of Object.keys(object).sort()) {
    const member = object[key];
    if (member !== undefined) {
      members.push(`${JSON.stringify(key)}:${serialize(member, ancestors)}`);
    }
  }
  return `{${members.join(',')}}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
