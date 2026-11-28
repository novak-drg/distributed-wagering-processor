import type { MoneyProps } from '../../../src/shared/money.ts';
import type { WalletBalanceChangedData } from '../../../src/wallet/domain/events/wallet-balance-changed.ts';
import { pollUntil } from '../support/poll.ts';
import type { TestQueues } from '../support/queues.ts';

// A consumer of the events queue as a downstream service would write one, to show the contract the
// outbox relies on. Delivery is at least once: the queue drops a copy sent again only within its
// 5-minute deduplication window, so the same event can arrive twice. A consumer therefore:
// - deduplicates by the eventId of the envelope, never by the broker's message id, which every
//   copy gets anew;
// - records the eventId in the same step as the effect (in a real consumer, the same database
//   transaction), so a copy that comes back after a crash finds it;
// - deletes the message only after that, so a crash before it loses nothing;
// - moves a wallet's balance by walletVersion, not by arrival: the FIFO order of the queue is an
//   optimization, and publishers of different instances may send one wallet's events in any order.

/** What became of one delivery. */
export type Handling = 'APPLIED' | 'DUPLICATE';

export interface Delivery {
  /** The broker's id of this copy. */
  readonly brokerMessageId: string;
  readonly eventId: string;
  readonly body: string;
  readonly handling: Handling;
}

/** What the consumer knows of one wallet. */
export interface WalletProjection {
  /** The balance after the highest walletVersion seen. */
  readonly version: number;
  readonly balance: MoneyProps;
  /** The walletVersion of every balance change applied: the effect that must happen once each. */
  readonly changes: readonly number[];
}

interface Envelope {
  readonly eventId: string;
  readonly eventType: string;
  readonly data: unknown;
}

const DRAIN_TIMEOUT_MS = 20_000;
const DRAIN_INTERVAL_MS = 10;

export class ReferenceEventConsumer {
  readonly deliveries: Delivery[] = [];
  readonly wallets = new Map<string, WalletProjection>();
  /** The consumer's own inbox: the ids of the events applied. */
  private readonly applied = new Set<string>();

  constructor(private readonly queues: TestQueues) {}

  /** Receives and handles until the events queue holds nothing, visible or in flight. */
  drain(): Promise<true> {
    return pollUntil(
      'the events queue drained by the consumer',
      async () => {
        if ((await this.receiveOnce()) > 0) {
          return undefined;
        }
        const { visible, notVisible } = await this.queues.counts('events');
        return visible === 0 && notVisible === 0 ? true : undefined;
      },
      { timeoutMs: DRAIN_TIMEOUT_MS, intervalMs: DRAIN_INTERVAL_MS },
    );
  }

  /** One receive: each message handled, then deleted. Resolves with how many came. */
  private async receiveOnce(): Promise<number> {
    const messages = await this.queues.receive('events', { waitTimeSeconds: 1 });
    for (const message of messages) {
      const body = message.Body ?? '';
      const envelope = JSON.parse(body) as Envelope;
      const handling = this.handle(envelope);
      this.deliveries.push({
        brokerMessageId: message.MessageId ?? '',
        eventId: envelope.eventId,
        body,
        handling,
      });
      await this.queues.deleteMessage('events', message);
    }
    return messages.length;
  }

  private handle(event: Envelope): Handling {
    if (this.applied.has(event.eventId)) {
      return 'DUPLICATE';
    }
    // One step: the id recorded and the effect applied together.
    this.applied.add(event.eventId);
    if (event.eventType === 'WalletBalanceChanged') {
      this.project(event.data as WalletBalanceChangedData);
    }
    return 'APPLIED';
  }

  private project(change: WalletBalanceChangedData): void {
    const current = this.wallets.get(change.walletId);
    const changes = [...(current?.changes ?? []), change.walletVersion];
    this.wallets.set(
      change.walletId,
      current === undefined || change.walletVersion > current.version
        ? { version: change.walletVersion, balance: change.balanceAfter, changes }
        : { ...current, changes },
    );
  }
}
