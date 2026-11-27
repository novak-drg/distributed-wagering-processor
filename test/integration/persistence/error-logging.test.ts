import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { createLogger } from '../../../src/observability/logging/logger.ts';
import { PersistenceError, WalletAlreadyExistsError } from '../../../src/shared/errors.ts';
import { Money } from '../../../src/shared/money.ts';
import { Wallet } from '../../../src/wallet/domain/wallet.ts';
import { MikroOrmWalletRepository } from '../../../src/wallet/infrastructure/persistence/mikro-orm-wallet.repository.ts';
import {
  WalletRecord,
  type WalletRow,
} from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { newId } from '../support/fixtures.ts';

// Section 12: no sensitive data in the logs. The `pg` error repeats the offending row in its detail
// (the duplicate key, the whole row of a failed CHECK), and MikroORM copies the detail into the
// message. Whatever leaves runner.run is logged here with the project's logger, cause chain
// included, and the text written must hold neither the player nor the amount.

let db: TestDatabase;
let wallets: MikroOrmWalletRepository;

beforeAll(async () => {
  db = await createTestDatabase();
  wallets = new MikroOrmWalletRepository(db.runner);
});

afterAll(async () => {
  await db?.drop();
});

/** A logger built by createLogger whose JSON lines are kept in memory. */
function capturingLogger() {
  const lines: string[] = [];
  const logger = createLogger(
    { logLevel: 'info', serviceName: 'error-logging-test' },
    {
      write: (line: string) => {
        lines.push(line);
      },
    },
  );
  return { logger, written: () => lines.join('') };
}

/** Logs `error` the two ways the application can, and returns everything written. */
function logged(error: unknown): string {
  const { logger, written } = capturingLogger();
  logger.error({ err: error }, 'the operation failed');
  logger.error(error);
  return written();
}

/** `error` and every cause below it. */
function causeChain(error: unknown): unknown[] {
  const chain: unknown[] = [];
  let current: unknown = error;
  while (current !== undefined && chain.length < 10) {
    chain.push(current);
    current = current instanceof Error ? current.cause : undefined;
  }
  return chain;
}

/** Every text an error carries: message, stack and each own field. */
function textOf(error: unknown): string {
  if (!(error instanceof Error)) {
    return String(error);
  }
  return Object.getOwnPropertyNames(error)
    .map((key) => String((error as unknown as Record<string, unknown>)[key]))
    .concat(String(error.stack))
    .join('\n');
}

/** The error `work` rejects with. Fails the test when it resolves. */
async function failureOf(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error('expected this to fail');
}

function walletOf(playerId: string): Wallet {
  return Wallet.open({
    id: newId(),
    playerId,
    initialBalance: Money.zero('BRL'),
    at: new Date(),
  }).wallet;
}

function walletRow(playerId: string, balance: string): WalletRow {
  const at = new Date();
  return {
    id: newId(),
    playerId,
    currency: 'BRL',
    balance,
    version: 1,
    createdAt: at,
    updatedAt: at,
  };
}

describe('a duplicate wallet, logged', () => {
  it('names neither the player in the error nor anywhere in its cause chain', async () => {
    const player = `player-dup-${newId()}`;
    await db.runner.run(() => wallets.insert(walletOf(player)));
    // The same conflict straight from the driver, outside the runner: its message names the player.
    const raw = await failureOf(db.orm.em.fork().insert(WalletRecord, walletRow(player, '0.00')));
    expect(textOf(raw)).toContain(player);

    const error = await failureOf(db.runner.run(() => wallets.insert(walletOf(player))));

    expect(error).toBeInstanceOf(WalletAlreadyExistsError);
    const chain = causeChain(error);
    expect(chain).toHaveLength(2);
    expect(chain[1]).toBeInstanceOf(PersistenceError);
    for (const link of chain) {
      expect(textOf(link)).not.toContain(player);
    }
    const output = logged(error);
    // The cause made it into the log line, reduced to its safe fields.
    expect(output).toContain('WalletAlreadyExistsError');
    expect(output).toContain('database error 23505 on constraint wallets_player_currency_key');
    expect(output).not.toContain(player);
  });

  it('would name the player if the driver error were kept as the cause', async () => {
    const player = `player-control-${newId()}`;
    await db.runner.run(() => wallets.insert(walletOf(player)));
    const raw = await failureOf(db.orm.em.fork().insert(WalletRecord, walletRow(player, '0.00')));

    // What the logs would hold without the conversion: proof that the check above can fail.
    const leaky = new WalletAlreadyExistsError(
      'a wallet for this player and currency already exists',
      {
        cause: raw,
      },
    );

    expect(logged(leaky)).toContain(player);
  });
});

describe('a CHECK violation, logged', () => {
  it('names neither the player nor the balance of the failing row', async () => {
    const player = `player-check-${newId()}`;
    const balance = '-4321.98';
    const raw = await failureOf(db.orm.em.fork().insert(WalletRecord, walletRow(player, balance)));
    // Straight from the driver, the failing row is in the message: player and balance.
    expect(textOf(raw)).toContain(player);
    expect(textOf(raw)).toContain(balance);
    expect(logged(raw)).toContain(player);

    const error = await failureOf(
      db.runner.run(() =>
        db.runner.transactionalEntityManager().insert(WalletRecord, walletRow(player, balance)),
      ),
    );

    expect(error).toBeInstanceOf(PersistenceError);
    expect(error).toMatchObject({ code: '23514', constraint: 'wallets_balance_non_negative' });
    expect(causeChain(error)).toHaveLength(1);
    const output = logged(error);
    expect(output).toContain('database error 23514 on constraint wallets_balance_non_negative');
    expect(output).not.toContain(player);
    expect(output).not.toContain(balance);
    expect(output).not.toContain('4321.98');
  });
});
