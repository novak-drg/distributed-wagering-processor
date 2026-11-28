import { describe, expect, it } from 'bun:test';
import { TransientFailureError } from '../../shared/errors.ts';
import {
  type AdmissionListener,
  WalletAdmission,
  type WalletAdmissionOptions,
  walletSlotsFor,
} from './wallet-admission.ts';

const HOT = 'wallet-hot';
const COLD = 'wallet-cold';

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Lets pending immediates and promise jobs run, `count` times. */
async function turns(count = 5): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** What the admission told, in order. */
class RecordingListener implements AdmissionListener {
  readonly events: string[] = [];
  readonly waits: number[] = [];

  queued(): void {
    this.events.push('queued');
  }

  waited(seconds: number): void {
    this.events.push('waited');
    this.waits.push(seconds);
  }
}

/** An admission whose runs record when they start and finish when the test says so. */
class Runs {
  readonly admission: WalletAdmission;
  readonly listener = new RecordingListener();
  readonly started: string[] = [];
  private readonly pending = new Map<string, Deferred<string>>();

  constructor(options: WalletAdmissionOptions) {
    this.admission = new WalletAdmission(options, this.listener);
  }

  submit(walletId: string, name: string): Promise<string> {
    const finish = deferred<string>();
    this.pending.set(name, finish);
    return this.admission.run(walletId, () => {
      this.started.push(name);
      return finish.promise;
    });
  }

  finish(name: string): void {
    this.pending.get(name)?.resolve(name);
  }

  fail(name: string, error: unknown): void {
    this.pending.get(name)?.reject(error);
  }

  /** The wallets the admission keeps a line for. */
  lines(): string[] {
    return [...(Reflect.get(this.admission, 'lines') as Map<string, unknown>).keys()];
  }
}

describe('walletSlotsFor', () => {
  it('gives a fifth of the pool, at least one', () => {
    expect(walletSlotsFor(20)).toBe(4);
    expect(walletSlotsFor(10)).toBe(2);
    expect(walletSlotsFor(9)).toBe(1);
    expect(walletSlotsFor(5)).toBe(1);
    expect(walletSlotsFor(1)).toBe(1);
    expect(walletSlotsFor(100)).toBe(20);
  });
});

describe('WalletAdmission', () => {
  it('refuses a slot count or a timeout that is not an integer of at least 1', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new WalletAdmission({ slotsPerWallet: bad, waitTimeoutMs: 1_000 })).toThrow(
        RangeError,
      );
      expect(() => new WalletAdmission({ slotsPerWallet: 1, waitTimeoutMs: bad })).toThrow(
        RangeError,
      );
    }
  });

  it('runs as many runs of one wallet at once as it has slots, and the next once one settles', async () => {
    const runs = new Runs({ slotsPerWallet: 2, waitTimeoutMs: 60_000 });

    const first = runs.submit(HOT, 'first');
    const second = runs.submit(HOT, 'second');
    expect(runs.admission.hasFreeSlot(HOT)).toBe(false);
    const third = runs.submit(HOT, 'third');
    await turns();

    expect(runs.started).toEqual(['first', 'second']);
    expect(runs.listener.events).toEqual(['queued']);

    runs.finish('second');
    expect(await second).toBe('second');
    await turns();
    expect(runs.started).toEqual(['first', 'second', 'third']);
    expect(runs.listener.events).toEqual(['queued', 'waited']);

    runs.finish('first');
    runs.finish('third');
    expect(await Promise.all([first, third])).toEqual(['first', 'third']);
    expect(runs.admission.hasFreeSlot(HOT)).toBe(true);
    expect(runs.lines()).toEqual([]);
  });

  it('starts the runs waiting in line in the order they arrived', async () => {
    const runs = new Runs({ slotsPerWallet: 1, waitTimeoutMs: 60_000 });
    const names = ['a', 'b', 'c', 'd', 'e'];

    const all = names.map((name) => runs.submit(HOT, name));
    for (const name of names) {
      await turns();
      expect(runs.started.at(-1)).toBe(name);
      runs.finish(name);
    }

    expect(await Promise.all(all)).toEqual(names);
    expect(runs.started).toEqual(names);
    expect(runs.lines()).toEqual([]);
  });

  it('never holds a wallet back for another wallet', async () => {
    const runs = new Runs({ slotsPerWallet: 1, waitTimeoutMs: 60_000 });

    const hot = [runs.submit(HOT, 'hot-1'), runs.submit(HOT, 'hot-2'), runs.submit(HOT, 'hot-3')];
    const cold = runs.submit(COLD, 'cold');
    await turns();

    expect(runs.started).toEqual(['hot-1', 'cold']);
    runs.finish('cold');
    expect(await cold).toBe('cold');
    expect(runs.admission.hasFreeSlot(COLD)).toBe(true);
    expect(runs.lines()).toEqual([HOT]);
    // Only the hot wallet's runs joined a line.
    expect(runs.listener.events).toEqual(['queued', 'queued']);

    for (const name of ['hot-1', 'hot-2', 'hot-3']) {
      await turns();
      runs.finish(name);
    }
    await Promise.all(hot);
    expect(runs.lines()).toEqual([]);
  });

  it('fails a run that waited past the timeout as LOCK_TIMEOUT, without running it or holding up the runs behind', async () => {
    const runs = new Runs({ slotsPerWallet: 1, waitTimeoutMs: 20 });

    const holding = runs.submit(HOT, 'holding');
    const late = runs.submit(HOT, 'late');
    const error = await late.then(
      () => undefined,
      (failure: unknown) => failure,
    );

    expect(error).toBeInstanceOf(TransientFailureError);
    expect(error).toMatchObject({ reason: 'LOCK_TIMEOUT', code: '55P03' });
    expect(runs.started).toEqual(['holding']);
    expect(runs.listener.events).toEqual(['queued', 'waited']);
    expect(runs.listener.waits[0]).toBeGreaterThanOrEqual(0.015);

    // The run that timed out left the line: the next one takes the slot once it is freed.
    const next = runs.submit(HOT, 'next');
    await turns();
    expect(runs.started).toEqual(['holding']);
    runs.finish('holding');
    await holding;
    await turns();
    expect(runs.started).toEqual(['holding', 'next']);
    runs.finish('next');
    await next;
    expect(runs.lines()).toEqual([]);
  });

  it('frees the slot of a run that fails and passes its error on as it is', async () => {
    const runs = new Runs({ slotsPerWallet: 1, waitTimeoutMs: 60_000 });
    const failure = new Error('the transaction failed');

    const failing = runs.submit(HOT, 'failing');
    const next = runs.submit(HOT, 'next');
    await turns();
    runs.fail('failing', failure);

    await expect(failing).rejects.toBe(failure);
    await turns();
    expect(runs.started).toEqual(['failing', 'next']);
    runs.finish('next');
    await next;
    expect(runs.lines()).toEqual([]);
  });

  it('frees the slot of a run whose work throws before returning a promise', async () => {
    const runs = new Runs({ slotsPerWallet: 1, waitTimeoutMs: 60_000 });
    const failure = new Error('thrown at once');

    await expect(
      runs.admission.run(HOT, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(runs.admission.hasFreeSlot(HOT)).toBe(true);
    expect(runs.lines()).toEqual([]);
  });

  it('tells nothing about runs that found a free slot', async () => {
    const runs = new Runs({ slotsPerWallet: 2, waitTimeoutMs: 60_000 });

    const both = [runs.submit(HOT, 'one'), runs.submit(HOT, 'two')];
    await turns();
    runs.finish('one');
    runs.finish('two');
    await Promise.all(both);

    expect(runs.listener.events).toEqual([]);
  });

  it('lets hundreds of concurrent runs over a few wallets all finish, never over the slots of a wallet', async () => {
    const listener = new RecordingListener();
    const admission = new WalletAdmission({ slotsPerWallet: 3, waitTimeoutMs: 60_000 }, listener);
    const wallets = ['w-1', 'w-2', 'w-3', 'w-4'];
    const inProgress = new Map<string, number>(wallets.map((wallet) => [wallet, 0]));
    let mostAtOnce = 0;

    const all = Array.from({ length: 400 }, (_, index) => {
      const wallet = wallets[index % wallets.length] as string;
      return admission.run(wallet, async () => {
        const now = (inProgress.get(wallet) ?? 0) + 1;
        inProgress.set(wallet, now);
        mostAtOnce = Math.max(mostAtOnce, now);
        await turns(1 + (index % 3));
        inProgress.set(wallet, (inProgress.get(wallet) ?? 0) - 1);
        return index;
      });
    });

    const results = await Promise.all(all);
    expect(results).toEqual(Array.from({ length: 400 }, (_, index) => index));
    expect(mostAtOnce).toBe(3);
    // 100 runs per wallet, 3 of them started at once: the other 97 waited in line.
    expect(listener.events.filter((event) => event === 'queued')).toHaveLength(4 * 97);
    expect(listener.waits).toHaveLength(4 * 97);
    expect((Reflect.get(admission, 'lines') as Map<string, unknown>).size).toBe(0);
  });
});
