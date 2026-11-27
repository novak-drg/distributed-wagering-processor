// JSON.stringify already escapes control characters and lone surrogates. U+FFFE and U+FFFF are left
// as they are, can only appear inside a JSON string, and fall outside what SQS accepts in a body.
const REFUSED_BY_SQS = /[\u{FFFE}\u{FFFF}]/gu;

/** JSON of `payload` with U+FFFE and U+FFFF escaped: SQS refuses both in a message body. */
export function toSqsMessageBody(payload: Readonly<Record<string, unknown>>): string {
  return JSON.stringify(payload).replace(
    REFUSED_BY_SQS,
    (character) => `\\u${character.charCodeAt(0).toString(16)}`,
  );
}
