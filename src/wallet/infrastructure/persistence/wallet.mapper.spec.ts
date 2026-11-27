import { describe, expect, it } from 'bun:test';
import { InvalidMoneyError } from '../../../shared/errors.ts';
import { Money } from '../../../shared/money.ts';
import { Wallet } from '../../domain/wallet.ts';
import { walletFromRow, walletToRow } from './wallet.mapper.ts';
import type { WalletRow } from './wallet.record.ts';

const MAX = '99999999999999999.99';

function walletRow(overrides: Partial<WalletRow> = {}): WalletRow {
  return {
    id: '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f',
    playerId: 'player-1',
    currency: 'BRL',
    balance: '125.50',
    version: 7,
    createdAt: new Date('2026-11-26T10:11:12.345Z'),
    updatedAt: new Date('2026-11-26T18:19:20.987Z'),
    ...overrides,
  };
}

describe('walletFromRow', () => {
  it('rebuilds every field of the wallet', () => {
    const row = walletRow();

    const wallet = walletFromRow(row);

    expect(wallet).toBeInstanceOf(Wallet);
    expect(wallet.id).toBe(row.id);
    expect(wallet.playerId).toBe('player-1');
    expect(wallet.currency).toBe('BRL');
    expect(wallet.balance.toJSON()).toEqual({ amount: '125.50', currency: 'BRL' });
    expect(wallet.version).toBe(7);
    expect(wallet.createdAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
    expect(wallet.updatedAt.toISOString()).toBe('2026-11-26T18:19:20.987Z');
  });

  it('reads the balance in the currency column', () => {
    const wallet = walletFromRow(walletRow({ currency: 'USD', balance: '3.00' }));

    expect(wallet.balance.equals(Money.from({ amount: '3.00', currency: 'USD' }))).toBe(true);
  });

  it('keeps no reference to the dates of the row', () => {
    const row = walletRow();
    const wallet = walletFromRow(row);

    row.createdAt.setTime(0);
    row.updatedAt.setTime(0);

    expect(wallet.createdAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
    expect(wallet.updatedAt.toISOString()).toBe('2026-11-26T18:19:20.987Z');
  });

  it('trusts the stored state instead of revalidating it', () => {
    // A blank playerId would be refused by Wallet.open; rehydrate rebuilds it as stored.
    const wallet = walletFromRow(walletRow({ playerId: ' ' }));

    expect(wallet.playerId).toBe(' ');
  });

  it.each([
    ['zero', '0.00'],
    ['the largest numeric(19,2) value', MAX],
  ])('reads a balance of %s', (_label, balance) => {
    expect(walletFromRow(walletRow({ balance })).balance.toJSON().amount).toBe(balance);
  });

  it('fails loudly on a balance that is not a valid stored amount', () => {
    expect(() => walletFromRow(walletRow({ balance: '-1.00' }))).toThrow(InvalidMoneyError);
  });
});

describe('walletToRow', () => {
  it('writes every column of the wallet', () => {
    const at = new Date('2026-11-26T10:11:12.345Z');
    const { wallet } = Wallet.open({
      id: '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f',
      playerId: 'player-1',
      initialBalance: Money.from({ amount: '40.00', currency: 'BRL' }),
      at,
      openingTransactionId: 'opening-transaction',
      openingEntryId: 'opening-entry',
    });

    expect(walletToRow(wallet)).toEqual({
      id: '0196f1c2-7a3b-7c4d-8e5f-0a1b2c3d4e5f',
      playerId: 'player-1',
      currency: 'BRL',
      balance: '40.00',
      version: 1,
      createdAt: at,
      updatedAt: at,
    });
  });

  it.each([
    ['all fields', walletRow()],
    ['a zero balance', walletRow({ balance: '0.00' })],
    ['the largest numeric(19,2) balance', walletRow({ balance: MAX })],
    ['another currency', walletRow({ currency: 'USD', balance: '0.01' })],
  ])('round-trips a row with %s unchanged', (_label, row) => {
    expect(walletToRow(walletFromRow(row))).toEqual(row);
  });

  it('writes the state after a movement', () => {
    const wallet = walletFromRow(walletRow({ balance: '100.00', version: 3 }));
    const at = new Date('2026-11-27T00:00:00.001Z');
    wallet.debit({
      money: Money.from({ amount: '30.00', currency: 'BRL' }),
      transactionId: 'transaction-1',
      entryId: 'entry-1',
      at,
    });

    expect(walletToRow(wallet)).toMatchObject({ balance: '70.00', version: 4, updatedAt: at });
  });

  it('returns dates the wallet does not share', () => {
    const wallet = walletFromRow(walletRow());
    const row = walletToRow(wallet);

    row.createdAt.setTime(0);

    expect(wallet.createdAt.toISOString()).toBe('2026-11-26T10:11:12.345Z');
  });

  it('refuses a wallet whose balance is in another currency, which one column cannot hold', () => {
    const wallet = Wallet.rehydrate({
      id: 'wallet-1',
      playerId: 'player-1',
      currency: 'BRL',
      balance: Money.from({ amount: '1.00', currency: 'USD' }),
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    expect(() => walletToRow(wallet)).toThrow('wallet balance currency differs');
  });

  it.each([
    ['a NUL', 'player-secret\u0000x'],
    ['a lone high surrogate', 'player-secret\uD800x'],
    ['a lone low surrogate', 'player-secret\uDC00x'],
  ])(
    'refuses a playerId with %s, which the column would not keep, without repeating it',
    (_label, playerId) => {
      const wallet = walletFromRow(walletRow({ playerId }));

      let thrown: unknown;
      try {
        walletToRow(wallet);
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toContain('wallets.player_id');
      expect((thrown as Error).message).not.toContain('player-secret');
    },
  );

  it('writes a playerId with a valid surrogate pair unchanged', () => {
    const row = walletRow({ playerId: 'player-🐒' });

    expect(walletToRow(walletFromRow(row)).playerId).toBe('player-🐒');
  });
});
