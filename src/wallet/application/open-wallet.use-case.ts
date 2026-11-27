import { OutboxMessage } from '../../messaging/domain/outbox-message.ts';
import type { OutboxRepository } from '../../messaging/domain/outbox-repository.ts';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import type { Clock } from '../../shared/clock.ts';
import {
  InvalidCommandError,
  InvalidMoneyError,
  InvalidWalletError,
  WalletAlreadyExistsError,
} from '../../shared/errors.ts';
import type { IdGenerator } from '../../shared/id-generator.ts';
import type { EventContext } from '../../shared/integration-event.ts';
import type { TransactionRunner } from '../../shared/transaction-runner.ts';
import { computePayloadHash } from '../../wagering/application/payload-hash.ts';
import { WagerTransactionProcessed } from '../../wagering/domain/events/wager-transaction-processed.ts';
import { INTERNAL_PROVIDER_ID, WagerTransaction } from '../../wagering/domain/wager-transaction.ts';
import { WagerTransactionKind } from '../../wagering/domain/wager-transaction-kind.ts';
import type { WagerTransactionRepository } from '../../wagering/domain/wager-transaction-repository.ts';
import { WalletBalanceChanged } from '../domain/events/wallet-balance-changed.ts';
import { SystemLedgerEntry } from '../domain/system-ledger-entry.ts';
import { type OpenedWallet, type OpenWalletProps, Wallet } from '../domain/wallet.ts';
import type { WalletLedgerEntry } from '../domain/wallet-ledger-entry.ts';
import type { WalletRepository } from '../domain/wallet-repository.ts';
import type { OpenWallet, OpenWalletCommand, OpenWalletOutcome } from './wallet.contract.ts';

/** The internal OPENING of a wallet opened with a positive balance, ready to be written. */
interface Opening {
  transaction: WagerTransaction;
  entry: WalletLedgerEntry;
  counterpart: SystemLedgerEntry;
  messages: OutboxMessage[];
}

/**
 * Opens a wallet. A positive initial balance is an applied OPENING transaction: the wallet, the
 * OPENING, its CREDIT entry, the house counterpart and both events are written in one SQL
 * transaction.
 */
export class OpenWalletUseCase implements OpenWallet {
  constructor(
    private readonly runner: TransactionRunner,
    private readonly wallets: WalletRepository,
    private readonly transactions: WagerTransactionRepository,
    private readonly outbox: OutboxRepository,
    private readonly clock: Clock,
    private readonly ids: IdGenerator,
    private readonly logger: ApplicationLogger,
  ) {}

  async execute(
    command: OpenWalletCommand,
    context: { correlationId: string },
  ): Promise<OpenWalletOutcome> {
    const now = this.clock.now();
    const walletId = this.ids.next();
    const openingTransactionId = this.ids.next();
    const openingEntryId = this.ids.next();
    const { wallet, openingEntry } = openWallet({
      id: walletId,
      playerId: command.playerId,
      initialBalance: command.initialBalance,
      at: now,
      openingTransactionId,
      openingEntryId,
    });
    const opening =
      openingEntry === undefined
        ? undefined
        : this.openingFor(wallet, openingEntry, openingTransactionId, now, context.correlationId);

    try {
      await this.runner.run(async () => {
        await this.wallets.insert(wallet);
        if (opening !== undefined) {
          await this.transactions.insert(opening.transaction);
          await this.wallets.appendOpeningEntry(opening.entry, opening.counterpart);
          await this.outbox.insertAll(opening.messages);
        }
      });
    } catch (error) {
      if (error instanceof WalletAlreadyExistsError) {
        // No walletId: the generated one was never stored and would point at nothing.
        this.logger.info({ outcome: 'ALREADY_EXISTS' }, 'wallet opened');
        return { type: 'ALREADY_EXISTS' };
      }
      throw error;
    }
    this.logger.info({ walletId: wallet.id, outcome: 'OPENED' }, 'wallet opened');
    return { type: 'OPENED', wallet };
  }

  private openingFor(
    wallet: Wallet,
    entry: WalletLedgerEntry,
    transactionId: string,
    now: Date,
    correlationId: string,
  ): Opening {
    const money = wallet.balance;
    const transaction = WagerTransaction.createOpening({
      id: transactionId,
      walletId: wallet.id,
      playerId: wallet.playerId,
      money,
      // The same derived fields createOpening stores on the transaction.
      payloadHash: computePayloadHash({
        providerId: INTERNAL_PROVIDER_ID,
        externalTransactionId: `opening:${wallet.id}`,
        playerId: wallet.playerId,
        walletId: wallet.id,
        roundId: 'opening',
        gameId: 'opening',
        kind: WagerTransactionKind.Opening,
        money,
      }),
      at: now,
    });
    const eventContext = (): EventContext => ({
      eventId: this.ids.next(),
      correlationId,
      occurredAt: now,
    });
    const counterpart = SystemLedgerEntry.counterpartOf(entry, transaction.systemAccountFor());
    const messages = [
      WagerTransactionProcessed.from(transaction, eventContext()),
      WalletBalanceChanged.from(wallet, entry, eventContext()),
    ].map((event) => OutboxMessage.enqueue(event));
    return { transaction, entry, counterpart, messages };
  }
}

/** Wallet.open with its input errors reported as an invalid command. */
function openWallet(props: OpenWalletProps): OpenedWallet {
  try {
    return Wallet.open(props);
  } catch (error) {
    if (error instanceof InvalidWalletError || error instanceof InvalidMoneyError) {
      throw new InvalidCommandError(error.message);
    }
    throw error;
  }
}
