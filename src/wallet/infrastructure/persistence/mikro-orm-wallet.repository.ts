import { LockMode } from '@mikro-orm/core';
import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { amountColumn } from '../../../database/money-columns.ts';
import { isUniqueViolation, toPersistenceError } from '../../../database/persistence-errors.ts';
import { isUuid } from '../../../database/uuid.ts';
import { ConcurrentModificationError, WalletAlreadyExistsError } from '../../../shared/errors.ts';
import type { SystemLedgerEntry } from '../../domain/system-ledger-entry.ts';
import type { Wallet } from '../../domain/wallet.ts';
import type { WalletLedgerEntry } from '../../domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../../domain/wallet-repository.ts';
import { systemLedgerEntryToRow } from './system-ledger-entry.mapper.ts';
import { SystemLedgerEntryRecord } from './system-ledger-entry.record.ts';
import { walletFromRow, walletToRow } from './wallet.mapper.ts';
import { WalletRecord } from './wallet.record.ts';
import { ledgerEntryToRow } from './wallet-ledger-entry.mapper.ts';
import { WalletLedgerEntryRecord } from './wallet-ledger-entry.record.ts';

const PLAYER_CURRENCY_KEY = 'wallets_player_currency_key';

/**
 * WalletRepository with explicit statements, sent in the order they are called because the
 * triggers depend on that order: no persist or flush. Reads bypass the identity map, because
 * writes never go through the Unit of Work.
 */
@Injectable()
export class MikroOrmWalletRepository implements WalletRepository {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async insert(wallet: Wallet): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    try {
      await em.insert(WalletRecord, walletToRow(wallet));
    } catch (error) {
      if (isUniqueViolation(error, PLAYER_CURRENCY_KEY)) {
        // The driver error names the player in its detail; only its safe fields go on as cause.
        throw new WalletAlreadyExistsError('a wallet for this player and currency already exists', {
          cause: toPersistenceError(error),
        });
      }
      throw error;
    }
  }

  async appendOpeningEntry(
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    if (entry.walletVersion !== 1) {
      throw new Error('an opening entry belongs to wallet version 1');
    }
    if (!entry.balanceBefore.isZero()) {
      throw new Error('an opening entry starts from a zero balance');
    }
    assertCounterpart(entry, counterpart);
    // The entry first: the counterpart's foreign key and trigger read it.
    await em.insert(WalletLedgerEntryRecord, ledgerEntryToRow(entry));
    await em.insert(SystemLedgerEntryRecord, systemLedgerEntryToRow(counterpart));
  }

  async findById(id: string): Promise<Wallet | undefined> {
    if (!isUuid(id)) {
      return undefined;
    }
    const em = this.runner.entityManager();
    const row = await em.findOne(WalletRecord, { id }, { disableIdentityMap: true });
    return row === null ? undefined : walletFromRow(row);
  }

  async lockById(id: string): Promise<Wallet | undefined> {
    // Taken before the id check, so a lock outside a transaction always fails loudly.
    const em = this.runner.transactionalEntityManager();
    if (!isUuid(id)) {
      return undefined;
    }
    const row = await em.findOne(
      WalletRecord,
      { id },
      { lockMode: LockMode.PESSIMISTIC_WRITE, disableIdentityMap: true },
    );
    return row === null ? undefined : walletFromRow(row);
  }

  async applyMovement(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    counterpart: SystemLedgerEntry,
  ): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    if (entry.walletId !== wallet.id) {
      throw new Error('the ledger entry belongs to another wallet');
    }
    if (entry.walletVersion !== wallet.version) {
      throw new Error('the ledger entry walletVersion differs from the wallet version');
    }
    if (!entry.balanceAfter.equals(wallet.balance)) {
      throw new Error('the ledger entry balanceAfter differs from the wallet balance');
    }
    assertCounterpart(entry, counterpart);
    const row = walletToRow(wallet);
    // The wallet first: the ledger trigger only accepts an entry matching the updated wallet.
    // The stored balance must also be the one the entry starts from, so a wallet object whose
    // balance drifted from its row cannot write an entry that breaks the ledger chain.
    const updated = await em.nativeUpdate(
      WalletRecord,
      { id: row.id, version: row.version - 1, balance: amountColumn(entry.balanceBefore) },
      { balance: row.balance, version: row.version, updatedAt: row.updatedAt },
    );
    if (updated !== 1) {
      throw new ConcurrentModificationError(
        'the wallet version or balance changed since it was read',
      );
    }
    await em.insert(WalletLedgerEntryRecord, ledgerEntryToRow(entry));
    await em.insert(SystemLedgerEntryRecord, systemLedgerEntryToRow(counterpart));
  }
}

/** The database refuses a counterpart that does not mirror its entry; this fails before any SQL. */
function assertCounterpart(entry: WalletLedgerEntry, counterpart: SystemLedgerEntry): void {
  if (!counterpart.isCounterpartOf(entry)) {
    throw new Error('the counterpart does not mirror the ledger entry');
  }
}
