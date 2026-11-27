import type { SystemLedgerEntry } from './system-ledger-entry.ts';
import type { Wallet } from './wallet.ts';
import type { WalletLedgerEntry } from './wallet-ledger-entry.ts';

export interface WalletRepository {
  /** INSERT. WalletAlreadyExistsError when (playerId, currency) is taken. */
  insert(wallet: Wallet): Promise<void>;
  /** INSERT of the opening CREDIT entry and then of its counterpart; the OPENING row must already exist. */
  appendOpeningEntry(entry: WalletLedgerEntry, counterpart: SystemLedgerEntry): Promise<void>;
  findById(id: string): Promise<Wallet | undefined>;
  /** SELECT ... FOR UPDATE: waits for the row lock and returns the committed state. */
  lockById(id: string): Promise<Wallet | undefined>;
  /**
   * UPDATE of balance, version and updatedAt guarded by the previous version, then INSERT of the
   * entry, then INSERT of its counterpart.
   */
  applyMovement(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void>;
}

export const WALLET_REPOSITORY = Symbol('WalletRepository');
