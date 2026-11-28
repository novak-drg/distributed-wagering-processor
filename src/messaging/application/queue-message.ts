/** What the queue consumer hands to a handler: the message, never the receipt handle. */
export interface QueueMessage {
  /** The id the broker gave this send; the same on every redelivery of it. */
  readonly brokerMessageId: string;
  readonly body: string;
  /** 1 on the first delivery. */
  readonly receiveCount: number;
  /**
   * From the correlationId message attribute when it is safe, otherwise the broker's message id,
   * so every delivery of the message carries the same one.
   */
  readonly correlationId: string;
}

/** What becomes of one message. `messageId` is the producer's id, when the body could be read. */
export type Disposition =
  | { readonly action: 'ACK'; readonly reason: string; readonly messageId?: string }
  | {
      readonly action: 'RETRY';
      readonly reason: string;
      readonly detail?: string;
      readonly messageId?: string;
    }
  | {
      readonly action: 'DEAD_LETTER';
      readonly reason: string;
      readonly detail?: string;
      readonly messageId?: string;
    };

/**
 * Longest disposition detail: the deadLetterDetail attribute keeps this many characters, and the
 * log line of the message carries no more.
 */
export const DEAD_LETTER_DETAIL_MAX_LENGTH = 1024;

/** `detail` cut to DEAD_LETTER_DETAIL_MAX_LENGTH, never in the middle of a surrogate pair. */
export function boundedDetail(detail: string): string {
  if (detail.length <= DEAD_LETTER_DETAIL_MAX_LENGTH) {
    return detail;
  }
  const cut = detail.slice(0, DEAD_LETTER_DETAIL_MAX_LENGTH);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/** Decides the disposition of one message; rejects only on a programming error. */
export interface QueueMessageHandler {
  handle(message: QueueMessage): Promise<Disposition>;
}
