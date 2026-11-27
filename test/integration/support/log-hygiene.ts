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

/**
 * Fields that would carry a player, an amount, a balance, a key or free text of an error or a
 * message if they ever were logged, at any depth. The `msg` of a line is the message of the line
 * itself and is never one of them.
 */
const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  'playerId',
  'player_id',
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
  'idempotency_key',
  'payloadHash',
  'payload_hash',
  'message',
  'detail',
  'cause',
  'body',
  'stack',
]);

/**
 * Top-level fields whose strings are not searched for amounts: generated, never input. The
 * top-level `stack` is the frames of an error written by `safeErrorFields`, so it is the one place
 * where `stack` is not a forbidden field: a nested one comes from a serialized error.
 */
const NOT_INPUT_FIELDS: ReadonlySet<string> = new Set(['time', 'stack']);

/**
 * The line of the queue consumer carries a `detail` by design: the validation problems as field
 * names and rules, or the name of an error, never a value. It is allowed at the top level of that
 * line only; its text is still searched for every registered text and amount.
 */
const DISPOSITION_LINE = 'queue message handled';

/** Names of numbers that measure time (`durationMs`, `waitSeconds`): never an amount. */
const MEASURE_FIELD = /(?:Ms|Seconds)$/;

const recorded: RecordedLine[] = [];
let producers = 0;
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

/** Notes that something that writes log lines (an application, an instance) was started. */
export function noteLogProducer(): void {
  producers += 1;
}

/** Every line recorded so far, in order. */
export function recordedLines(): readonly RecordedLine[] {
  return recorded;
}

const isDigit = (char: string | undefined): boolean =>
  char !== undefined && char >= '0' && char <= '9';

/** A value inside a bigger number does not count: no digit and no dot right before it. */
const isLeftEdge = (char: string | undefined): boolean =>
  char === undefined || !(char === '.' || isDigit(char));

/** The value ends there: no digit follows, and a dot follows only as a full stop, not before a digit. */
const isRightEdge = (text: string, at: number): boolean => {
  const char = text[at];
  return char === undefined || !(isDigit(char) || (char === '.' && isDigit(text[at + 1])));
};

/**
 * Whether `amount` occurs in `text` as a whole token: no digit and no dot right before it, no digit
 * after it (a dot not followed by a digit is a full stop), and trailing zeros do not make a
 * different value (`8.23` is found in `8.2300`).
 */
function containsAmountToken(text: string, amount: string): boolean {
  const decimal = amount.includes('.');
  for (let at = text.indexOf(amount); at !== -1; at = text.indexOf(amount, at + 1)) {
    let end = at + amount.length;
    // Zeros after the last decimal digit of a decimal amount do not change its value.
    while (decimal && text[end] === '0') {
      end += 1;
    }
    if (isLeftEdge(text[at - 1]) && isRightEdge(text, end)) {
      return true;
    }
  }
  return false;
}

/**
 * The numeric value of a registered amount with cents, or undefined: not a plain decimal, or a
 * whole number. A JSON number cannot tell `1.00` from a duration of 1 ms or a status of 200, so
 * only a value with a fraction is told from the numbers every line carries.
 */
function numericValue(amount: string): number | undefined {
  const value = /^-?\d+(?:\.\d+)?$/.test(amount) ? Number(amount) : undefined;
  return value === undefined || Number.isInteger(value) ? undefined : value;
}

interface LineParts {
  /** Every field name, at any depth, but those a line may carry by design (see collect). */
  readonly fields: string[];
  /** Every string value, at any depth, but the top-level `time` and `stack`. */
  readonly strings: string[];
  /** The top-level `time` and `stack` strings. */
  readonly generated: string[];
  /** Every number, at any depth. */
  readonly numbers: number[];
}

/** Walks a parsed line through objects and arrays. */
function collect(value: unknown, topLevel: boolean, parts: LineParts): void {
  if (typeof value === 'string') {
    parts.strings.push(value);
  } else if (typeof value === 'number') {
    parts.numbers.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) {
      collect(item, false, parts);
    }
  } else if (typeof value === 'object' && value !== null) {
    for (const [field, item] of Object.entries(value)) {
      // The top-level `stack` is written by safeErrorFields: frames only, never a forbidden field.
      const allowed =
        topLevel &&
        (field === 'stack' ||
          (field === 'detail' && (value as { msg?: unknown }).msg === DISPOSITION_LINE));
      if (!allowed) {
        parts.fields.push(field);
      }
      if (topLevel && NOT_INPUT_FIELDS.has(field) && typeof item === 'string') {
        parts.generated.push(item);
      } else if (typeof item === 'number' && MEASURE_FIELD.test(field)) {
        // A duration is measured, not written by a test, and many have two decimals.
      } else {
        collect(item, false, parts);
      }
    }
  }
}

/** The parts of a JSON line; a line that is not JSON is one string. */
function partsOf(line: string): LineParts {
  const parts: LineParts = { fields: [], strings: [], generated: [], numbers: [] };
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
 * once JSON escapes are undone); a registered amount as a whole token (see containsAmountToken) in
 * any string value or field name except the top-level `time` and `stack`; a JSON number equal to a
 * registered amount with cents (`8.23` and "8.23"); a field whose name carries such data (playerId, money,
 * amount, balance..., idempotencyKey, payloadHash, or the free text of an error or a message:
 * message, detail, cause, body, stack) at any depth, but the `stack` of the top level. A line that
 * is not JSON is checked as one string: texts and amounts anywhere in it. At most one leak per
 * reason and line. Empty registered values are ignored.
 */
export function findLeaks(lines: readonly RecordedLine[], sensitive: SensitiveValues): Leak[] {
  const texts = [...sensitive.texts].filter((text) => text !== '');
  // A text JSON writes as it is shows in the raw line; one it escapes, only once decoded.
  const verbatim = texts.filter((text) => JSON.stringify(text) === `"${text}"`);
  const escaped = texts.filter((text) => JSON.stringify(text) !== `"${text}"`);
  const amounts = [...sensitive.amounts].filter((amount) => amount !== '');
  const numeric = new Set(
    amounts.map(numericValue).filter((value): value is number => value !== undefined),
  );
  const leaks: Leak[] = [];
  for (const { source, line } of lines) {
    const reasons = new Set<string>();
    const { fields, strings, generated, numbers } = partsOf(line);
    const decoded = [...strings, ...generated, ...fields].join('\n');
    if (
      verbatim.some((text) => line.includes(text)) ||
      escaped.some((text) => line.includes(text) || decoded.includes(text))
    ) {
      reasons.add('registered text');
    }
    // A line feed is a token edge and no amount holds one, so joining keeps every token apart.
    // Field names are searched too: a value used as a key is still written.
    const searchable = [...strings, ...fields].join('\n');
    if (
      amounts.some((amount) => containsAmountToken(searchable, amount)) ||
      numbers.some((value) => numeric.has(value))
    ) {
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
export function sweepRecordedLogs(): {
  readonly lines: number;
  /** How many applications or instances were started: nothing recorded after that is a failure. */
  readonly producers: number;
  readonly leaks: readonly Leak[];
} {
  return {
    lines: recorded.length,
    producers,
    leaks: findLeaks(recorded, { texts: sensitiveTexts, amounts: sensitiveAmounts }),
  };
}
