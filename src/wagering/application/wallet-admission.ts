import { TransientFailureError } from '../../shared/errors.ts';

/** The SQLSTATE PostgreSQL fails a lock wait with once lock_timeout runs out. */
const LOCK_TIMEOUT_SQLSTATE = '55P03';

/**
 * Slots per wallet for a pool of `poolMax` connections: a fifth of the pool, at least one, so one
 * wallet never holds more than a fifth of the connections while it waits for its own row lock.
 */
export function walletSlotsFor(poolMax: number): number {
  return Math.max(1, Math.floor(poolMax / 5));
}

export interface WalletAdmissionOptions {
  /** Runs of one wallet that may be in progress at once in this instance. */
  readonly slotsPerWallet: number;
  /** How long a run waits in line for a slot before it fails as LOCK_TIMEOUT. */
  readonly waitTimeoutMs: number;
}

export const WALLET_ADMISSION_OPTIONS = Symbol('WalletAdmissionOptions');

/** What the admission tells about the runs that had to wait in line. */
export interface AdmissionListener {
  /** A run found every slot of its wallet taken and joined the line. */
  queued(): void;
  /** How long a run that joined the line waited, until its slot or its timeout. */
  waited(seconds: number): void;
}

const SILENT: AdmissionListener = { queued: () => {}, waited: () => {} };

interface Waiter {
  admit(): void;
}

/** One wallet's runs: how many hold a slot, and the ones waiting for one, in arrival order. */
interface WalletLine {
  running: number;
  readonly waiting: Set<Waiter>;
}

/**
 * Limits the runs of one wallet in progress at once in this instance, so the runs piling up on a
 * contended wallet wait here, without a pooled connection, instead of taking the pool from the other
 * wallets. A local optimisation, not the consistency guarantee: the wallet row lock in PostgreSQL
 * still orders the runs, across instances too. Nor is it a lock shared by the wallets: each has its
 * own line, and the map that holds the lines is all they share.
 */
export class WalletAdmission {
  private readonly slotsPerWallet: number;
  private readonly waitTimeoutMs: number;
  private readonly lines = new Map<string, WalletLine>();

  constructor(
    options: WalletAdmissionOptions,
    private readonly listener: AdmissionListener = SILENT,
  ) {
    for (const value of [options.slotsPerWallet, options.waitTimeoutMs]) {
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RangeError('wallet admission options must be integers of at least 1');
      }
    }
    this.slotsPerWallet = options.slotsPerWallet;
    this.waitTimeoutMs = options.waitTimeoutMs;
  }

  /** Whether a run of `walletId` would start now, without waiting in line. */
  hasFreeSlot(walletId: string): boolean {
    return (this.lines.get(walletId)?.running ?? 0) < this.slotsPerWallet;
  }

  /**
   * Runs `work` once `walletId` has a free slot, first come first served, and frees the slot when it
   * settles. Waiting longer than the timeout fails with TransientFailureError LOCK_TIMEOUT and the
   * SQLSTATE of a lock wait PostgreSQL gave up on, so callers retry it like one; the run leaves the
   * line without holding up the runs behind it.
   */
  async run<T>(walletId: string, work: () => Promise<T>): Promise<T> {
    await this.admit(walletId);
    try {
      return await work();
    } finally {
      this.release(walletId);
    }
  }

  private admit(walletId: string): Promise<void> {
    let line = this.lines.get(walletId);
    if (line === undefined) {
      line = { running: 0, waiting: new Set() };
      this.lines.set(walletId, line);
    }
    if (line.running < this.slotsPerWallet) {
      line.running += 1;
      return Promise.resolve();
    }
    const { waiting } = line;
    const startedAt = performance.now();
    const waited = (): void => this.listener.waited((performance.now() - startedAt) / 1000);
    this.listener.queued();
    // Each run is settled before the listener hears of it, so the slot handed over is always used.
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        admit: () => {
          clearTimeout(timer);
          resolve();
          waited();
        },
      };
      const timer = setTimeout(() => {
        waiting.delete(waiter);
        reject(new TransientFailureError('LOCK_TIMEOUT', LOCK_TIMEOUT_SQLSTATE));
        waited();
      }, this.waitTimeoutMs);
      waiting.add(waiter);
    });
  }

  /** Hands the slot to the first run in line, or frees it; a wallet with nothing left is dropped. */
  private release(walletId: string): void {
    const line = this.lines.get(walletId);
    if (line === undefined) {
      return;
    }
    const next = line.waiting.values().next();
    if (!next.done) {
      line.waiting.delete(next.value);
      next.value.admit();
      return;
    }
    line.running -= 1;
    if (line.running === 0) {
      this.lines.delete(walletId);
    }
  }
}
