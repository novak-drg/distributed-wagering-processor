/** What the queue consumer hands to a handler: the message, never the receipt handle. */
export interface QueueMessage {
  /** The id the broker gave this send; the same on every redelivery of it. */
  readonly brokerMessageId: string;
  readonly body: string;
  /** 1 on the first delivery. */
  readonly receiveCount: number;
  /** From the correlationId message attribute when it is safe, otherwise a new id. */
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

/** Decides the disposition of one message; rejects only on a programming error. */
export interface QueueMessageHandler {
  handle(message: QueueMessage): Promise<Disposition>;
}
