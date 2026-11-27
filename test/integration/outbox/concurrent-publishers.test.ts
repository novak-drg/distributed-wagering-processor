import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import type { SQSClient } from '@aws-sdk/client-sqs';
import type {
  EventPublisher,
  PublishResult,
} from '../../../src/messaging/application/event-publisher.ts';
import { OutboxMessage } from '../../../src/messaging/domain/outbox-message.ts';
import { MikroOrmOutboxRepository } from '../../../src/messaging/infrastructure/persistence/mikro-orm-outbox.repository.ts';
import { IntegrationEvent } from '../../../src/shared/integration-event.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';
import { createTestQueues, type TestQueues } from '../support/queues.ts';
import { FixedClock } from '../wagering-application/support.ts';
import {
  BATCH_SIZE,
  connectInstance,
  drainEvents,
  type Instance,
  outboxPublisher,
  outboxRows,
  publishAll,
  sqsPublisher,
} from './support.ts';

// Two publishers, each with its own database pool and SQS client, drain the same outbox at the
// same time. A gate inside the publish call opens only when both are inside it, so every pass of
// one overlaps a pass of the other with both claims still locked.

setDefaultTimeout(60_000);

const ROWS = 200;
const WALLETS = 20;
/** A guard against a gate that never opens; never a way to order the publishers. */
const GATE_GUARD_MS = 20_000;

let db: TestDatabase;
let queues: TestQueues;
let second: Instance;
const clients: SQSClient[] = [];

beforeAll(async () => {
  db = await createTestDatabase();
  queues = await createTestQueues();
  second = await connectInstance(db, 'second-publisher');
});

afterAll(async () => {
  for (const client of clients) {
    client.destroy();
  }
  await second?.close();
  await queues?.delete();
  await db?.drop();
});

class SampleHappened extends IntegrationEvent<{ walletId: string; sequence: number }> {
  readonly eventType = 'SampleHappened';
  readonly version = 1;

  constructor(walletId: string, sequence: number, occurredAt: Date) {
    super({
      eventId: newId(),
      aggregateId: newId(),
      correlationId: `corr-${sequence}`,
      occurredAt,
      data: { walletId, sequence },
    });
  }
}

/**
 * A reusable gate for `parties` callers: each round opens once all of them are waiting, then the
 * next round starts. A round that does not fill within the guard rejects.
 */
function cyclicGate(parties: number): () => Promise<void> {
  let waiting = 0;
  let open: () => void = () => {};
  let opened = Promise.resolve();
  const nextRound = () => {
    opened = new Promise<void>((resolve) => {
      open = resolve;
    });
  };
  nextRound();
  return () => {
    const round = opened;
    const release = open;
    waiting += 1;
    if (waiting === parties) {
      waiting = 0;
      nextRound();
      release();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const guard = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the other publisher never joined')),
        GATE_GUARD_MS,
      );
    });
    return Promise.race([round, guard]).finally(() => clearTimeout(timer));
  };
}

/** The real publisher behind the gate, recording the ids of every call. */
class GatedPublisher implements EventPublisher {
  readonly calls: string[][] = [];
  gateFailures = 0;

  constructor(
    private readonly inner: EventPublisher,
    private readonly gate: () => Promise<void>,
  ) {}

  async publish(messages: readonly OutboxMessage[]): Promise<PublishResult> {
    this.calls.push(messages.map((message) => message.id));
    try {
      await this.gate();
    } catch (error) {
      this.gateFailures += 1;
      throw error;
    }
    return this.inner.publish(messages);
  }
}

describe('two publishers over the same outbox', () => {
  it('claim disjoint rows on every overlapping pass, publish each event once and leave nothing pending', async () => {
    const wallets = Array.from({ length: WALLETS }, () => newId());
    const start = Date.parse('2026-11-27T10:00:00.000Z');
    const messages = Array.from({ length: ROWS }, (_, index) =>
      OutboxMessage.enqueue(
        new SampleHappened(wallets[index % WALLETS] ?? '', index, new Date(start + index)),
      ),
    );
    await second.runner.run(() => second.outbox.insertAll(messages));
    const ids = new Set(messages.map((message) => message.id));

    const gate = cyclicGate(2);
    const clock = new FixedClock(new Date(Date.now() + 60_000));
    const sqsA = sqsPublisher(queues);
    const sqsB = sqsPublisher(queues);
    clients.push(sqsA.client, sqsB.client);
    const gatedA = new GatedPublisher(sqsA.publisher, gate);
    const gatedB = new GatedPublisher(sqsB.publisher, gate);
    const a = outboxPublisher({
      runner: db.runner,
      outbox: new MikroOrmOutboxRepository(db.runner),
      publisher: gatedA,
      clock,
    });
    const b = outboxPublisher({
      runner: second.runner,
      outbox: second.outbox,
      publisher: gatedB,
      clock,
    });

    const [reportsA, reportsB] = await Promise.all([
      publishAll(a.outboxPublisher),
      publishAll(b.outboxPublisher),
    ]);

    expect(gatedA.gateFailures + gatedB.gateFailures).toBe(0);
    // Every pass of each publisher went through the gate with a full batch, alongside the other.
    const rounds = ROWS / BATCH_SIZE / 2;
    expect(gatedA.calls.map((call) => call.length)).toEqual(Array(rounds).fill(BATCH_SIZE));
    expect(gatedB.calls.map((call) => call.length)).toEqual(Array(rounds).fill(BATCH_SIZE));
    for (const report of [...reportsA, ...reportsB]) {
      expect(report).toEqual({ claimed: BATCH_SIZE, published: BATCH_SIZE, failed: 0 });
    }

    const claimedByA = gatedA.calls.flat();
    const claimedByB = gatedB.calls.flat();
    const setA = new Set(claimedByA);
    expect(setA.size).toBe(claimedByA.length);
    expect(new Set(claimedByB).size).toBe(claimedByB.length);
    expect(claimedByB.filter((id) => setA.has(id))).toEqual([]);
    expect(new Set([...claimedByA, ...claimedByB])).toEqual(ids);

    const rows = (await outboxRows(db)).filter((row) => ids.has(row.id));
    expect(rows).toHaveLength(ROWS);
    expect(rows.filter((row) => row.publishedAt === null)).toEqual([]);
    expect(rows.filter((row) => row.attempts !== 0)).toEqual([]);

    const events = await drainEvents(queues);
    expect(events).toHaveLength(ROWS);
    const received = events.map((event) => event.body.eventId);
    expect(new Set(received)).toEqual(ids);
    expect(new Set(events.map((event) => event.deduplicationId))).toEqual(ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const event of events) {
      const row = byId.get(event.body.eventId);
      if (row === undefined) {
        throw new Error('an event without an outbox row');
      }
      expect(event.body).toStrictEqual(row.payload);
      expect(event.groupId).toBe(row.payload.data.walletId as string);
    }
  });
});
