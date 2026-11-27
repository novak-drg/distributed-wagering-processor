// Every log line a test run writes, and the sensitive values its tests generate, kept in this
// module's state so one check at the end of the run can look at all of them.

export interface RecordedLine {
  /** Where the line came from: "app", "harness", or an instance name. */
  readonly source: string;
  readonly line: string;
}

export interface SensitiveValues {
  /** Player ids and idempotency keys: no line may contain them anywhere. */
  readonly texts: ReadonlySet<string>;
  /** Amounts and balances: no string of a line may contain them as a whole token. */
  readonly amounts: ReadonlySet<string>;
}

export interface Leak {
  readonly source: string;
  /** "registered text", "registered amount" or "forbidden field <name>"; never the value itself. */
  readonly reason: string;
  readonly line: string;
}

/** Fields that would carry a player, an amount, a balance or a key if they ever were logged. */
const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'playerId',
  'money',
  'amount',
  'balance',
  'initialBalance',
  'storedBalance',
  'calculatedBalance',
  'difference',
  'balanceBefore',
  'balanceAfter',
  'idempotencyKey',
  'payloadHash',
]);

/** Top-level fields whose strings are not searched for amounts: generated, never input. */
const NOT_INPUT_FIELDS: ReadonlySet<string> = new Set(['time', 'stack']);

const recorded: RecordedLine[] = [];
const sensitiveTexts = new Set<string>();
const sensitiveAmounts = new Set<string>();

/** Registers texts no log line of the run may contain. */
export function markSensitiveText(...texts: string[]): void {
  for (const text of texts) {
    // An empty text would be found in every line.
    if (text !== '') {
      sensitiveTexts.add(text);
    }
  }
}

/** Registers amounts no string of any log line of the run may contain. */
export function markSensitiveAmount(...amounts: string[]): void {
  for (const amount of amounts) {
    if (amount !== '') {
      sensitiveAmounts.add(amount);
    }
  }
}

/** Keeps a log line written during the run. */
export function recordLogLine(source: string, line: string): void {
  if (line !== '') {
    recorded.push({ source, line });
  }
}

const isTokenEdge = (char: string | undefined): boolean =>
  char === undefined || !(char === '.' || (char >= '0' && char <= '9'));

/** Whether `amount` occurs in `text` with no digit and no dot right before or right after it. */
function containsAmountToken(text: string, amount: string): boolean {
  for (let at = text.indexOf(amount); at !== -1; at = text.indexOf(amount, at + 1)) {
    if (isTokenEdge(text[at - 1]) && isTokenEdge(text[at + amount.length])) {
      return true;
    }
  }
  return false;
}

interface LineParts {
  /** Every field name, at any depth. */
  readonly fields: string[];
  /** Every string value, at any depth, but the top-level `time` and `stack`. */
  readonly strings: string[];
  /** The top-level `time` and `stack` strings. */
  readonly generated: string[];
}

/** Walks a parsed line through objects and arrays. */
function collect(value: unknown, topLevel: boolean, parts: LineParts): void {
  if (typeof value === 'string') {
    parts.strings.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collect(item, false, parts);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const [field, item] of Object.entries(value)) {
      parts.fields.push(field);
      if (topLevel && NOT_INPUT_FIELDS.has(field) && typeof item === 'string') {
        parts.generated.push(item);
      } else {
        collect(item, false, parts);
      }
    }
  }
}

/** The parts of a JSON line; a line that is not JSON is one string. */
function partsOf(line: string): LineParts {
  const parts: LineParts = { fields: [], strings: [], generated: [] };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    parts.strings.push(line);
    return parts;
  }
  collect(value, true, parts);
  return parts;
}

/**
 * The leaks of the lines: a registered text anywhere in the raw line (or in a string or field name
 * once JSON escapes are undone); a registered amount as a whole token (not next to a digit or a dot)
 * in any string value except the top-level `time` and `stack`; a field whose name carries such data
 * (playerId, money, amount, balance..., idempotencyKey, payloadHash) at any depth. Numbers are not
 * amounts: money never leaves as a number. A line that is not JSON is checked as one string: texts
 * and amounts anywhere in it. At most one leak per reason and line. Empty registered values are
 * ignored.
 */
export function findLeaks(lines: readonly RecordedLine[], sensitive: SensitiveValues): Leak[] {
  const texts = [...sensitive.texts].filter((text) => text !== '');
  // A text JSON writes as it is shows in the raw line; one it escapes, only once decoded.
  const verbatim = texts.filter((text) => JSON.stringify(text) === `"${text}"`);
  const escaped = texts.filter((text) => JSON.stringify(text) !== `"${text}"`);
  const amounts = [...sensitive.amounts].filter((amount) => amount !== '');
  const leaks: Leak[] = [];
  for (const { source, line } of lines) {
    const reasons = new Set<string>();
    const { fields, strings, generated } = partsOf(line);
    const decoded = [...strings, ...generated, ...fields].join('\n');
    if (
      verbatim.some((text) => line.includes(text)) ||
      escaped.some((text) => line.includes(text) || decoded.includes(text))
    ) {
      reasons.add('registered text');
    }
    // A line feed is a token edge and no amount holds one, so joining keeps every token apart.
    const searchable = strings.join('\n');
    if (amounts.some((amount) => containsAmountToken(searchable, amount))) {
      reasons.add('registered amount');
    }
    for (const field of fields) {
      if (FORBIDDEN_FIELDS.has(field)) {
        reasons.add(`forbidden field ${field}`);
      }
    }
    for (const reason of reasons) {
      leaks.push({ source, reason, line });
    }
  }
  return leaks;
}

/** findLeaks over everything recorded so far, with the number of lines checked. */
export function sweepRecordedLogs(): { readonly lines: number; readonly leaks: readonly Leak[] } {
  return {
    lines: recorded.length,
    leaks: findLeaks(recorded, { texts: sensitiveTexts, amounts: sensitiveAmounts }),
  };
}
