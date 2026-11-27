import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from 'bun:test';
import { CURRENCY } from '../integration/api/support.ts';
import { openWallet } from '../integration/support/fixtures.ts';
import { markSensitiveAmount } from '../integration/support/log-hygiene.ts';
import { pollUntil } from '../integration/support/poll.ts';
import {
  type ParsedFamily,
  type ParsedSample,
  parsePrometheusText,
  sampleValue,
} from '../integration/support/prometheus-text.ts';
import { wagerMessage } from '../integration/support/wager-messages.ts';
import { expectFinalConsistency } from './support/final-consistency.ts';
import { type Instance, killAllInstances } from './support/instances.ts';
import { createProcessEnv, type ProcessEnv } from './support/process-env.ts';

// Three real processes on one database and one set of queues, each scraped on its own GET /metrics.
// What each instance did is counted by that instance only, so the totals add up across the three;
// what is read from the shared database and queues is the same on every one.

setDefaultTimeout(120_000);

const INSTANCES = ['instance-1', 'instance-2', 'instance-3'];
const MESSAGES = 10;
const OPENING_BALANCE = '100.00';
const STAKE = { amount: '1.00', currency: CURRENCY };
/** 100.00 minus the ten bets. */
const EXPECTED_BALANCE = '90.00';
markSensitiveAmount(EXPECTED_BALANCE);

/** Gauges read from what the instances share: every instance must report the same samples. */
const GLOBAL_GAUGES: ReadonlySet<string> = new Set([
  'outbox_pending_messages',
  'wager_transactions_pending_reference',
  'sqs_queue_messages',
]);
const SOURCES = ['postgres', 'sqs'];

const HANDLED_TIMEOUT_MS = 30_000;
const HANDLED_INTERVAL_MS = 50;
/** The publisher of each instance looks for due rows every 500 ms. */
const PUBLISHED_TIMEOUT_MS = 20_000;
const PUBLISHED_INTERVAL_MS = 25;
/** Each gauge source answers within 1 s, whatever the dependency does. */
const SCRAPE_TIMEOUT_MS = 5_000;

let env: ProcessEnv;

beforeAll(async () => {
  env = await createProcessEnv();
  // Every start settles before the hook ends, so none is still retrying when afterAll cleans up.
  const results = await Promise.allSettled(INSTANCES.map((name) => env.start(name)));
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
});

afterAll(async () => {
  try {
    await env?.close();
  } finally {
    await killAllInstances();
  }
});

interface Scrape {
  readonly instance: string;
  readonly families: readonly ParsedFamily[];
}

async function scrape(instance: Instance): Promise<Scrape> {
  const response = await fetch(`${instance.baseUrl}/metrics`, {
    signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
  });
  const text = await response.text();
  expect({ instance: instance.name, status: response.status }).toEqual({
    instance: instance.name,
    status: 200,
  });
  return { instance: instance.name, families: parsePrometheusText(text) };
}

/** One scrape of every instance the file started, at the same time. */
function scrapeAll(): Promise<Scrape[]> {
  return Promise.all(env.started.map(scrape));
}

/** A counter summed over the instances; a series an instance never recorded counts as 0. */
function sumOf(
  scrapes: readonly Scrape[],
  name: string,
  labels: Readonly<Record<string, string>> = {},
): number {
  return scrapes.reduce(
    (total, { families }) => total + (sampleValue(families, name, labels) ?? 0),
    0,
  );
}

function globalsOf({ families }: Scrape): ParsedSample[] {
  return families
    .filter((family) => GLOBAL_GAUGES.has(family.name))
    .flatMap((family) => family.samples);
}

/** The global gauges of every instance equal those of the first, and both sources up on each. */
function expectSameGlobals(scrapes: readonly Scrape[], queueNames: readonly string[]): void {
  const [first] = scrapes;
  if (first === undefined) {
    throw new Error('no instance was scraped');
  }
  expect(scrapes.map((each) => ({ instance: each.instance, globals: globalsOf(each) }))).toEqual(
    scrapes.map((each) => ({ instance: each.instance, globals: globalsOf(first) })),
  );
  // Present, not just equal: a source left out would give every instance the same empty family.
  const queueSeries = globalsOf(first)
    .filter((sample) => sample.name === 'sqs_queue_messages')
    .map((sample) => `${sample.labels.queue} ${sample.labels.state}`)
    .sort();
  expect(queueSeries).toEqual(
    queueNames.flatMap((queue) => [`${queue} in_flight`, `${queue} visible`]).sort(),
  );
  for (const each of scrapes) {
    expect({
      instance: each.instance,
      up: SOURCES.map((source) => sampleValue(each.families, 'metrics_source_up', { source })),
    }).toEqual({ instance: each.instance, up: SOURCES.map(() => 1) });
  }
}

/** The file's queue role of a queue name: queue, dlq or events. */
function roleOf(queue: string): string {
  return Object.entries(env.queues.names).find(([, name]) => name === queue)?.[0] ?? queue;
}

/** Every series of these families as `name{labels} value`, queues by role, for the summary line. */
function seriesOf(scrape: Scrape | undefined, names: ReadonlySet<string>): string {
  return (scrape?.families ?? [])
    .filter((family) => names.has(family.name))
    .flatMap((family) => family.samples)
    .map((sample) => {
      const labels = Object.entries(sample.labels).map(
        ([label, value]) => `${label}=${label === 'queue' ? roleOf(value) : value}`,
      );
      return `${sample.name}{${labels.join(',')}} ${sample.value}`;
    })
    .join(' ');
}

describe('GET /metrics of three instances on one database and one set of queues', () => {
  it('counters add up across the instances and the global gauges are the same on each', async () => {
    const { wallet } = await openWallet(env.db, { balance: OPENING_BALANCE });
    const messages = Array.from({ length: MESSAGES }, () =>
      wagerMessage(wallet, { data: { money: STAKE } }),
    );

    // Each message is built once and the same text sent twice, under two deduplication ids, so the
    // broker delivers both copies and only the inbox tells them apart. One group per message.
    for (const [index, message] of messages.entries()) {
      const body = JSON.stringify(message);
      const groupId = `${wallet.id}:${index}`;
      await env.queues.send(body, { groupId });
      await env.queues.send(body, { groupId });
    }

    const ids = new Set(messages.map((message) => message.messageId));
    await pollUntil(
      'both copies of every message handled and the wager queue empty',
      async () => {
        const handled = env.started
          .flatMap((instance) => instance.withMessage('queue message handled'))
          .filter((record) => ids.has(String(record.messageId)));
        if (handled.length < 2 * MESSAGES) {
          return undefined;
        }
        const counts = await env.queues.counts('queue');
        return counts.visible === 0 && counts.notVisible === 0 ? true : undefined;
      },
      { timeoutMs: HANDLED_TIMEOUT_MS, intervalMs: HANDLED_INTERVAL_MS },
    );

    // Every event published and nobody has read the events queue yet: the queue gauge of the events
    // queue is a positive number, the same on the three, and the number of outbox rows.
    const outbox = await pollUntil(
      'every outbox event published',
      async () => {
        const [row] = await env.db.sql<{ events: number; unpublished: number }>(
          `SELECT count(*)::integer AS events,
                  count(*) FILTER (WHERE published_at IS NULL)::integer AS unpublished
             FROM outbox_messages`,
        );
        return row !== undefined && row.unpublished === 0 ? row : undefined;
      },
      { timeoutMs: PUBLISHED_TIMEOUT_MS, intervalMs: PUBLISHED_INTERVAL_MS },
    );
    expect(outbox.events).toBeGreaterThan(0);
    const { names } = env.queues;
    const queueNames = [names.queue, names.dlq, names.events];
    const beforeDrain = await scrapeAll();
    expect(
      beforeDrain.map((each) => ({
        instance: each.instance,
        eventsVisible: sampleValue(each.families, 'sqs_queue_messages', {
          queue: names.events,
          state: 'visible',
        }),
      })),
    ).toEqual(
      beforeDrain.map((each) => ({ instance: each.instance, eventsVisible: outbox.events })),
    );
    expectSameGlobals(beforeDrain, queueNames);

    await expectFinalConsistency(env, {
      appliedMessageIds: messages.map((message) => message.messageId),
      transactions: messages.map((message) => ({
        providerId: message.data.providerId,
        externalTransactionId: message.data.externalTransactionId,
      })),
      balances: { [wallet.id]: EXPECTED_BALANCE },
    });

    // Quiet: each instance counted only what it handled itself, so the sum is the whole.
    const quiet = await scrapeAll();
    expect({
      duplicates: sumOf(quiet, 'duplicate_deliveries_total'),
      processed: sumOf(quiet, 'wager_transactions_total', {
        status: 'PROCESSED',
        replay: 'false',
      }),
    }).toEqual({ duplicates: MESSAGES, processed: MESSAGES });
    expectSameGlobals(quiet, queueNames);

    const counters = new Set(['duplicate_deliveries_total', 'wager_transactions_total']);
    console.info(
      [
        ...quiet.map((each) => `metrics of ${each.instance}: ${seriesOf(each, counters)}`),
        `global gauges of every instance before the drain: ${seriesOf(beforeDrain[0], GLOBAL_GAUGES)}`,
        `global gauges of every instance once quiet: ${seriesOf(quiet[0], GLOBAL_GAUGES)}`,
      ].join('\n'),
    );
  });
});
