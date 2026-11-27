import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
} from '@aws-sdk/client-sqs';
import type { TestDatabase } from '../../integration/support/database.ts';
import type { TestQueues } from '../../integration/support/queues.ts';
import { unpublishedOutboxRows } from './quiet.ts';

// MiniStack rebuilds a FIFO queue's deduplication cache on every send, and that cache keeps one
// entry per message sent in the last 5 minutes, deleted or not: a send gets slower with every
// message sent to the queue recently (a batch of 10 on 1.5.44: 2.6 ms fresh, 28 ms after 20 000
// sent, 110 ms after 40 000), and the emulator, one process, is busy for every queue meanwhile.
// Nothing consumes the events queue in a run, so recreating it between repetitions loses nothing
// and keeps one repetition from slowing the next.

/** Attributes the broker sets itself: not passed when creating the queue again. */
const BROKER_SET = new Set([
  'ApproximateNumberOfMessages',
  'ApproximateNumberOfMessagesNotVisible',
  'ApproximateNumberOfMessagesDelayed',
  'CreatedTimestamp',
  'LastModifiedTimestamp',
  'QueueArn',
]);
/** Attributes that change with use or time: not compared. */
const CHANGING = new Set([
  'ApproximateNumberOfMessages',
  'ApproximateNumberOfMessagesNotVisible',
  'ApproximateNumberOfMessagesDelayed',
  'CreatedTimestamp',
  'LastModifiedTimestamp',
]);

type EventsQueueOf = Pick<TestQueues, 'client' | 'names' | 'urls'>;

async function attributesOf(
  queues: EventsQueueOf,
  leaveOut: ReadonlySet<string>,
): Promise<Record<string, string>> {
  const { Attributes } = await queues.client.send(
    new GetQueueAttributesCommand({ QueueUrl: queues.urls.events, AttributeNames: ['All'] }),
  );
  return Object.fromEntries(
    Object.entries(Attributes ?? {}).filter(([name]) => !leaveOut.has(name)),
  );
}

/**
 * Deletes the events queue and creates it again with the same name and attributes; resolves with
 * the milliseconds it took. Throws when the new queue has another URL (the instances looked theirs
 * up once and keep it) or other attributes. Only for when nothing is being published to it.
 */
export async function recreateEventsQueue(queues: EventsQueueOf): Promise<number> {
  const started = performance.now();
  const before = await attributesOf(queues, CHANGING);
  await queues.client.send(new DeleteQueueCommand({ QueueUrl: queues.urls.events }));
  const { QueueUrl } = await queues.client.send(
    new CreateQueueCommand({
      QueueName: queues.names.events,
      Attributes: Object.fromEntries(
        Object.entries(before).filter(([name]) => !BROKER_SET.has(name)),
      ),
    }),
  );
  if (QueueUrl !== queues.urls.events) {
    throw new Error('the recreated events queue has another URL than the instances use');
  }
  const after = await attributesOf(queues, CHANGING);
  const differing = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (name) => before[name] !== after[name],
  );
  if (differing.length > 0) {
    throw new Error(`the recreated events queue differs in ${differing.sort().join(', ')}`);
  }
  return performance.now() - started;
}

/**
 * Recreates the events queue when every outbox row is published, so that no send is in flight;
 * resolves with how long it took, or NaN when some row was not published and the queue was left
 * as it was.
 */
export async function freshEventsQueue(db: TestDatabase, queues: EventsQueueOf): Promise<number> {
  if ((await unpublishedOutboxRows(db)) > 0) {
    return Number.NaN;
  }
  return recreateEventsQueue(queues);
}
