import { describe, expect, it, spyOn } from 'bun:test';
import type { CounterName, HistogramName, MetricLabels, Metrics } from '../../../shared/metrics.ts';
import { Money } from '../../../shared/money.ts';
import { LedgerDirection } from '../../domain/ledger-direction.ts';
import { SystemAccount } from '../../domain/system-account.ts';
import { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import { Wallet } from '../../domain/wallet.ts';
import { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../../domain/wallet-repository.ts';
import { LockTimingWalletRepository } from './lock-timing-wallet.repository.ts';

interface Observation {
  readonly name: HistogramName;
  readonly value: number;
  readonly labels: MetricLabels | undefined;
}

class RecordingMetrics implements Metrics {
  readonly increments: CounterName[] = [];
  readonly observations: Observation[] = [];

  increment(name: CounterName): void {
    this.increments.push(name);
  }

  observe(name: HistogramName, value: number, labels?: MetricLabels): void {
    this.observations.push({ name, value, labels });
  }
}

type Call = readonly [method: keyof WalletRepository, ...args: unknown[]];

/** Records every call and answers what each test sets. */
class FakeWalletRepository implements WalletRepository {
  readonly calls: Call[] = [];
  found: Wallet | undefined;
  lock: () => Promise<Wallet | undefined> = async () => this.found;

  async insert(wallet: Wallet): Promise<void> {
    this.calls.push(['insert', wallet]);
  }

  async appendOpeningEntry(
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void> {
    this.calls.push(['appendOpeningEntry', entry, counterpart]);
  }

  async findById(id: string): Promise<Wallet | undefined> {
    this.calls.push(['findById', id]);
    return this.found;
  }

  lockById(id: string): Promise<Wallet | undefined> {
    this.calls.push(['lockById', id]);
    return this.lock();
  }

  async applyMovement(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void> {
    this.calls.push(['applyMovement', wallet, entry, counterpart]);
  }
}

const AT = new Date('2026-11-27T12:00:00.000Z');
const WALLET_ID = '0195f0a0-0000-7000-8000-000000000001';

function wallet(): Wallet {
  return Wallet.open({
    id: WALLET_ID,
    playerId: 'player-lock-timing',
    initialBalance: Money.zero('BRL'),
    at: AT,
  }).wallet;
}

function entry(id: string, transactionId: string, walletVersion: number): WalletLedgerEntry {
  return WalletLedgerEntry.create({
    id,
    walletId: WALLET_ID,
    transactionId,
    direction: LedgerDirection.Credit,
    money: Money.from({ amount: '10.00', currency: 'BRL' }),
    balanceBefore: Money.zero('BRL'),
    balanceAfter: Money.from({ amount: '10.00', currency: 'BRL' }),
    walletVersion,
    createdAt: AT,
  });
}

/** Two distinct entries with their own counterparts, so a dropped or swapped argument shows. */
function movements() {
  const opening = entry(
    '0195f0a0-0000-7000-8000-000000000002',
    '0195f0a0-0000-7000-8000-000000000003',
    1,
  );
  const moved = entry(
    '0195f0a0-0000-7000-8000-000000000004',
    '0195f0a0-0000-7000-8000-000000000005',
    2,
  );
  return {
    opening,
    openingCounterpart: SystemLedgerEntry.counterpartOf(opening, SystemAccount.Funding),
    moved,
    movedCounterpart: SystemLedgerEntry.counterpartOf(moved, SystemAccount.Payouts),
  };
}

function build() {
  const inner = new FakeWalletRepository();
  const metrics = new RecordingMetrics();
  return { inner, metrics, repository: new LockTimingWalletRepository(inner, metrics) };
}

describe('LockTimingWalletRepository', () => {
  it('delegates insert, appendOpeningEntry, findById and applyMovement without observing', async () => {
    const { inner, metrics, repository } = build();
    const opened = wallet();
    const { opening, openingCounterpart, moved, movedCounterpart } = movements();
    inner.found = opened;

    await repository.insert(opened);
    await repository.appendOpeningEntry(opening, openingCounterpart);
    const found = await repository.findById(WALLET_ID);
    await repository.applyMovement(opened, moved, movedCounterpart);

    expect(found).toBe(opened);
    expect(inner.calls).toEqual([
      ['insert', opened],
      ['appendOpeningEntry', opening, openingCounterpart],
      ['findById', WALLET_ID],
      ['applyMovement', opened, moved, movedCounterpart],
    ]);
    expect(inner.calls[0]?.[1]).toBe(opened);
    // The same objects, in their places: nothing rebuilt, dropped or swapped on the way.
    expect(inner.calls[1]?.slice(1)).toHaveLength(2);
    expect(inner.calls[1]?.[1]).toBe(opening);
    expect(inner.calls[1]?.[2]).toBe(openingCounterpart);
    expect(inner.calls[3]?.slice(1)).toHaveLength(3);
    expect(inner.calls[3]?.[2]).toBe(moved);
    expect(inner.calls[3]?.[3]).toBe(movedCounterpart);
    expect(metrics.observations).toEqual([]);
    expect(metrics.increments).toEqual([]);
  });

  it('passes on the errors of the delegated methods as they are', async () => {
    const { inner, repository } = build();
    const failure = new Error('insert failed');
    inner.insert = async () => {
      throw failure;
    };

    await expect(repository.insert(wallet())).rejects.toBe(failure);
  });

  it('returns what lockById of the inner repository returns and observes it once', async () => {
    const { inner, metrics, repository } = build();
    const locked = wallet();
    inner.found = locked;

    expect(await repository.lockById(WALLET_ID)).toBe(locked);
    inner.found = undefined;
    expect(await repository.lockById(WALLET_ID)).toBeUndefined();

    expect(inner.calls).toEqual([
      ['lockById', WALLET_ID],
      ['lockById', WALLET_ID],
    ]);
    expect(metrics.observations.map(({ name, labels }) => [name, labels])).toEqual([
      ['wallet_lock_wait_seconds', undefined],
      ['wallet_lock_wait_seconds', undefined],
    ]);
    for (const { value } of metrics.observations) {
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(0);
    }
  });

  it('observes the time from the call to the answer, in seconds, only once the lock is answered', async () => {
    const { inner, metrics, repository } = build();
    let answer: (value: Wallet | undefined) => void = () => {};
    inner.lock = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const now = spyOn(performance, 'now').mockReturnValueOnce(1_000).mockReturnValueOnce(1_250);
    try {
      const pending = repository.lockById(WALLET_ID);
      expect(metrics.observations).toEqual([]);
      answer(undefined);
      await pending;

      expect(now).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
    expect(metrics.observations).toEqual([
      { name: 'wallet_lock_wait_seconds', value: 0.25, labels: undefined },
    ]);
  });

  it('observes once when lockById fails, and the error leaves unchanged', async () => {
    const { inner, metrics, repository } = build();
    const failure = new Error('canceling statement due to lock timeout');
    inner.lock = async () => {
      throw failure;
    };

    await expect(repository.lockById(WALLET_ID)).rejects.toBe(failure);

    expect(metrics.observations).toHaveLength(1);
    expect(metrics.observations[0]?.name).toBe('wallet_lock_wait_seconds');
    expect(metrics.observations[0]?.value).toBeGreaterThanOrEqual(0);
  });
});
