import { ApiClient } from '../../integration/api/support.ts';
import { createTestDatabase, type TestDatabase } from '../../integration/support/database.ts';
import { pollUntil } from '../../integration/support/poll.ts';
import { SqsProxy } from '../../integration/support/proxies.ts';
import { createTestQueues, type TestQueues } from '../../integration/support/queues.ts';
import { waitForSessionsGone } from './database-sessions.ts';
import { type Instance, startInstance } from './instances.ts';

export interface ProcessEnvOptions {
  /** Visibility timeout of the file's wager queue and DLQ; 5 s unless given. */
  readonly visibilityTimeoutSeconds?: number;
  /**
   * SQS_MAX_RECEIVE_COUNT of the instances, the consumer's limit; 10 unless given. The redrive
   * policy of the file's wager queue gets twice it (redriveMaxReceiveCount): 20 by default.
   */
  readonly maxReceiveCount?: number;
}

/** One test file's world: its database, its three queues, and the instances started on them. */
export interface ProcessEnv {
  readonly db: TestDatabase;
  readonly queues: TestQueues;
  /** The latest instance of each name; a restart replaces the entry. */
  readonly instances: ReadonlyMap<string, Instance>;
  /** The proxy in front of MiniStack of the latest instance of each name. */
  readonly proxies: ReadonlyMap<string, SqsProxy>;
  /** Every instance the file started, the dead ones included, in the order they started. */
  readonly started: readonly Instance[];
  /** Starts an instance (or starts it again after it died) with a new port and a new proxy. */
  start(name: string): Promise<Instance>;
  /** An HTTP client on that instance. */
  api(name: string): ApiClient;
  /**
   * Waits until no instance that died has a call still open at the broker. A process killed in
   * the middle of a long poll leaves the poll open there until its wait ends (up to 5 s), and the
   * broker can still hand it a message, which then stays in flight for its visibility timeout.
   */
  waitForCallsOfDeadInstances(): Promise<void>;
  /** Kills every instance, waits for their sessions to go, deletes the queues, drops the database. */
  close(): Promise<void>;
}

/** The 5 s long poll of a consumer, plus the receive deadline margin and room for a slow machine. */
const OPEN_CALLS_TIMEOUT_MS = 15_000;
const OPEN_CALLS_INTERVAL_MS = 25;

/** Waits for every promise and then rethrows the first failure, if any. */
async function settleAll(promises: readonly Promise<unknown>[]): Promise<void> {
  const failure = (await Promise.allSettled(promises)).find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure !== undefined) {
    throw failure.reason;
  }
}

/**
 * A database with every migration and three queues of its own (visibility 5 s, consumer limit 10
 * and so a redrive limit of 20, unless given) for one test file. Call close() in afterAll.
 */
export async function createProcessEnv(options: ProcessEnvOptions = {}): Promise<ProcessEnv> {
  const db = await createTestDatabase();
  let queues: TestQueues;
  try {
    queues = await createTestQueues({
      visibilityTimeoutSeconds: options.visibilityTimeoutSeconds ?? 5,
      maxReceiveCount: options.maxReceiveCount ?? 10,
    });
  } catch (error) {
    await db.drop();
    throw error;
  }

  const instances = new Map<string, Instance>();
  const proxies = new Map<string, SqsProxy>();
  const started: Instance[] = [];
  /** Every proxy started, kept until close() so the calls of a dead instance can still be read. */
  const allProxies: SqsProxy[] = [];
  const proxyOfInstance = new Map<Instance, SqsProxy>();

  const instanceOf = (name: string): Instance => {
    const instance = instances.get(name);
    if (instance === undefined) {
      throw new Error(`no instance named ${name} was started`);
    }
    return instance;
  };

  return {
    db,
    queues,
    instances,
    proxies,
    started,
    async start(name) {
      if (instances.get(name)?.running) {
        throw new Error(`${name} is still running`);
      }
      const proxy = new SqsProxy({ name });
      allProxies.push(proxy);
      let instance: Instance;
      try {
        instance = await startInstance({
          name,
          env: { DATABASE_NAME: db.name, ...queues.env, SQS_ENDPOINT: proxy.url },
        });
      } catch (error) {
        proxy.stop();
        throw error;
      }
      instances.set(name, instance);
      proxies.set(name, proxy);
      proxyOfInstance.set(instance, proxy);
      started.push(instance);
      return instance;
    },
    api(name) {
      return new ApiClient(instanceOf(name).baseUrl);
    },
    async waitForCallsOfDeadInstances() {
      await pollUntil(
        'no call of a dead instance open at the broker',
        async () =>
          started.every(
            (instance) =>
              instance.running ||
              (proxyOfInstance.get(instance)?.waitingOnBroker().length ?? 0) === 0,
          )
            ? true
            : undefined,
        { timeoutMs: OPEN_CALLS_TIMEOUT_MS, intervalMs: OPEN_CALLS_INTERVAL_MS },
      );
    },
    async close() {
      // DROP DATABASE fails while the instances are still connected.
      try {
        await settleAll(started.map((instance) => instance.kill()));
      } finally {
        try {
          await waitForSessionsGone(db, [...new Set(started.map((instance) => instance.name))]);
        } finally {
          try {
            for (const proxy of allProxies) {
              proxy.stop();
            }
          } finally {
            try {
              await queues.delete();
            } finally {
              await db.drop();
            }
          }
        }
      }
    },
  };
}
