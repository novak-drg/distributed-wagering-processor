import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { MikroORM } from '@mikro-orm/postgresql';
import { ledgerCheckOrmOptions } from '../../../src/tools/check-ledger.ts';
import type { WalletRow } from '../../../src/wallet/infrastructure/persistence/wallet.record.ts';
import { createTestDatabase, type TestDatabase } from '../support/database.ts';
import { openWallet, sqlOf, walletBalances } from '../support/fixtures.ts';
import { walletApplication } from '../wallet-application/support.ts';
import { checkedBooksOf, runLedgerCheck } from './support.ts';

// The sums by currency cannot see two wallets whose stored balances are off by the same amount in
// opposite directions; the count of divergent wallets, read in the same statement, can.

/**
 * Two wallets of 100.00 whose stored balances are moved by +10.00 and -10.00 with the user
 * triggers of wallets off, so the deferred check of a matching entry is never queued.
 */
async function forgeCompensatingBalances(db: TestDatabase): Promise<[WalletRow, WalletRow]> {
  const { wallet: above } = await openWallet(db);
  const { wallet: below } = await openWallet(db);
  await db.runner.run(async () => {
    const sql = sqlOf(db.runner.transactionalEntityManager());
    await sql('ALTER TABLE wallets DISABLE TRIGGER USER');
    await sql('UPDATE wallets SET balance = ? WHERE id = ?', ['110.00', above.id]);
    await sql('UPDATE wallets SET balance = ? WHERE id = ?', ['90.00', below.id]);
    await sql('ALTER TABLE wallets ENABLE TRIGGER USER');
  });
  return [above, below];
}

describe('stored balances off by +10.00 in one wallet and -10.00 in another', () => {
  let db: TestDatabase;
  let forged: [WalletRow, WalletRow];

  // Every sum closes: only the divergent wallets open the books.
  const expected = {
    balanced: false,
    unbalancedEntries: 0,
    currencies: [
      {
        currency: 'BRL',
        wallets: { credits: '200.00', debits: '0.00' },
        accounts: {
          FUNDING: { credits: '0.00', debits: '200.00' },
          STAKES: { credits: '0.00', debits: '0.00' },
          PAYOUTS: { credits: '0.00', debits: '0.00' },
        },
        storedBalances: '200.00',
        divergentWallets: 2,
        total: '0.00',
        storedBalancesMatch: false,
        balanced: false,
      },
    ],
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    forged = await forgeCompensatingBalances(db);
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('leaves each wallet off its own ledger, which its reconciliation reports', async () => {
    const [above, below] = forged;
    const app = walletApplication(db);

    expect(await walletBalances(db, above.id)).toMatchObject({
      stored: '110.00',
      reconstructed: '100.00',
    });
    expect(await walletBalances(db, below.id)).toMatchObject({
      stored: '90.00',
      reconstructed: '100.00',
    });
    for (const wallet of forged) {
      const outcome = await app.reconcile.execute(wallet.id);
      expect(outcome.type === 'RECONCILED' && outcome.report.consistent).toBe(false);
    }
  });

  it('the global check counts both wallets and opens BRL although its sums close', async () => {
    expect(await checkedBooksOf(db)).toEqual(expected);
  });

  it('ledger:check exits with 1 and prints the count, never a wallet or a balance of one', async () => {
    const ledgerCheck = await runLedgerCheck(db);

    expect(ledgerCheck.code).toBe(1);
    expect(JSON.parse(ledgerCheck.stdout)).toEqual(expected);
    for (const output of [ledgerCheck.stdout, ledgerCheck.stderr]) {
      for (const secret of [
        ...forged.flatMap((wallet) => [wallet.id, wallet.playerId]),
        '110.00',
        '90.00',
      ]) {
        expect(output).not.toContain(secret);
      }
    }
  });
});

describe('the connection of ledger:check', () => {
  let db: TestDatabase;

  beforeAll(async () => {
    db = await createTestDatabase();
  });

  afterAll(async () => {
    await db?.drop();
  });

  it('runs every statement under the statement timeout of the command', async () => {
    const orm = await MikroORM.init({
      ...ledgerCheckOrmOptions(db.config),
      contextName: 'ledger-check',
    });
    try {
      const rows = await orm.em
        .fork()
        .execute<{ statement_timeout: string }[]>('SHOW statement_timeout');

      expect(rows).toEqual([{ statement_timeout: '30s' }]);
    } finally {
      await orm.close(true);
    }
  });
});
