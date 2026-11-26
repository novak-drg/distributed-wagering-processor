import { isBlank } from '../../shared/blank.ts';
import { InvalidMessageStateError } from '../../shared/errors.ts';

export interface InboxMessageState {
  messageId: string;
  consumerName: string;
  payloadHash: string;
  receivedAt: Date;
  processedAt?: Date;
}

export type ReceiveInboxProps = Omit<InboxMessageState, 'processedAt'>;

export class InboxMessage {
  private readonly _receivedAt: Date;
  private _processedAt: Date | undefined;

  private constructor(
    public readonly messageId: string,
    public readonly consumerName: string,
    public readonly payloadHash: string,
    receivedAt: Date,
    processedAt?: Date,
  ) {
    // Date is mutable: keep private copies so nobody outside can change this message through one.
    this._receivedAt = new Date(receivedAt);
    this._processedAt = processedAt === undefined ? undefined : new Date(processedAt);
  }

  static receive(props: ReceiveInboxProps): InboxMessage {
    if (isBlank(props.messageId)) {
      throw new InvalidMessageStateError('messageId is required');
    }
    if (isBlank(props.consumerName)) {
      throw new InvalidMessageStateError('consumerName is required');
    }
    if (isBlank(props.payloadHash)) {
      throw new InvalidMessageStateError('payloadHash is required');
    }
    return new InboxMessage(
      props.messageId,
      props.consumerName,
      props.payloadHash,
      props.receivedAt,
    );
  }

  /** Rebuilds persisted state as is; nothing is validated. */
  static rehydrate(state: InboxMessageState): InboxMessage {
    return new InboxMessage(
      state.messageId,
      state.consumerName,
      state.payloadHash,
      state.receivedAt,
      state.processedAt,
    );
  }

  get receivedAt(): Date {
    return new Date(this._receivedAt);
  }

  get processedAt(): Date | undefined {
    return this._processedAt === undefined ? undefined : new Date(this._processedAt);
  }

  isProcessed(): boolean {
    return this._processedAt !== undefined;
  }

  markProcessed(at: Date): void {
    if (this.isProcessed()) {
      throw new InvalidMessageStateError('inbox message is already processed');
    }
    this._processedAt = new Date(at);
  }
}
