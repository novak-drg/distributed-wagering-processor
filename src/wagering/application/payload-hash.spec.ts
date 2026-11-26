import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import { Money } from '../../shared/money.ts';
import { WagerTransaction } from '../domain/wager-transaction.ts';
import { WagerTransactionKind } from '../domain/wager-transaction-kind.ts';
import { computePayloadHash, type PayloadHashFields } from './payload-hash.ts';

function brl(amount: string): Money {
  return Money.from({ amount, currency: 'BRL' });
}

const fields: PayloadHashFields = {
  providerId: 'provider-a',
  externalTransactionId: 'transaction-123',
  playerId: 'player-1',
  walletId: 'wallet-1',
  roundId: 'round-987',
  gameId: 'fortune-chimp',
  kind: WagerTransactionKind.Bet,
  money: brl('25.00'),
};

const hash = computePayloadHash(fields);

describe('computePayloadHash', () => {
  it('is the lowercase hex SHA-256 of the documented canonical JSON', () => {
    const canonical =
      '{"externalTransactionId":"transaction-123","gameId":"fortune-chimp","kind":"BET",' +
      '"money":{"amount":"25.00","currency":"BRL"},"playerId":"player-1",' +
      '"providerId":"provider-a","roundId":"round-987","walletId":"wallet-1"}';

    expect(hash).toBe(createHash('sha256').update(canonical, 'utf8').digest('hex'));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is stable for the same fields', () => {
    expect(computePayloadHash({ ...fields })).toBe(hash);
  });

  it('does not depend on the key order of the input', () => {
    const reordered: PayloadHashFields = {
      money: brl('25.00'),
      kind: WagerTransactionKind.Bet,
      gameId: 'fortune-chimp',
      roundId: 'round-987',
      walletId: 'wallet-1',
      playerId: 'player-1',
      externalTransactionId: 'transaction-123',
      providerId: 'provider-a',
    };

    expect(computePayloadHash(reordered)).toBe(hash);
  });

  it.each([
    ['25', '25.00'],
    ['25.5', '25.50'],
  ])('treats amount "%s" and "%s" as the same payload', (a, b) => {
    expect(computePayloadHash({ ...fields, money: brl(a) })).toBe(
      computePayloadHash({ ...fields, money: brl(b) }),
    );
  });

  it('ignores transport metadata passed along with the business fields', () => {
    const withTransport = {
      ...fields,
      idempotencyKey: 'provider-a:transaction-123',
      messageId: 'msg-123',
      occurredAt: '2026-07-29T15:00:00.000Z',
      type: 'WagerTransactionRequested',
    };

    expect(computePayloadHash(withTransport)).toBe(hash);
  });

  it('treats an undefined reference as an absent one', () => {
    expect(computePayloadHash({ ...fields, referenceExternalTransactionId: undefined })).toBe(hash);
  });

  it.each([
    ['providerId', { providerId: 'provider-b' }],
    ['externalTransactionId', { externalTransactionId: 'transaction-124' }],
    ['playerId', { playerId: 'player-2' }],
    ['walletId', { walletId: 'wallet-2' }],
    ['roundId', { roundId: 'round-988' }],
    ['gameId', { gameId: 'other-game' }],
    ['kind', { kind: WagerTransactionKind.Win }],
    ['money amount', { money: brl('25.01') }],
    ['money currency', { money: Money.from({ amount: '25.00', currency: 'USD' }) }],
    ['added reference', { referenceExternalTransactionId: 'bet-1' }],
  ] as const)('changes when the %s changes', (_field, change) => {
    expect(computePayloadHash({ ...fields, ...change })).not.toBe(hash);
  });

  it('changes when the reference changes', () => {
    const withReference = { ...fields, kind: WagerTransactionKind.Refund };

    expect(
      computePayloadHash({ ...withReference, referenceExternalTransactionId: 'bet-1' }),
    ).not.toBe(computePayloadHash({ ...withReference, referenceExternalTransactionId: 'bet-2' }));
  });
});

describe('computePayloadHash with incomplete input', () => {
  const requiredFields = [
    'providerId',
    'externalTransactionId',
    'playerId',
    'walletId',
    'roundId',
    'gameId',
    'kind',
  ] as const;

  it.each(requiredFields)('refuses a missing %s', (field) => {
    const incomplete: Partial<PayloadHashFields> = { ...fields };
    delete incomplete[field];

    expect(() => computePayloadHash(incomplete as PayloadHashFields)).toThrow(TypeError);
  });

  it.each(requiredFields)('refuses an empty or whitespace-only %s', (field) => {
    for (const blank of ['', '   ', '\t']) {
      expect(() => computePayloadHash({ ...fields, [field]: blank })).toThrow(TypeError);
    }
  });

  it.each([[''], ['  ']])('refuses a provided but blank reference %j', (reference) => {
    expect(() =>
      computePayloadHash({
        ...fields,
        kind: WagerTransactionKind.Refund,
        referenceExternalTransactionId: reference,
      }),
    ).toThrow(TypeError);
  });
});

describe('Idempotency key with a divergent payload', () => {
  const stored = WagerTransaction.create({
    ...fields,
    id: 'tx-1',
    idempotencyKey: 'provider-a:transaction-123',
    payloadHash: hash,
    createdAt: new Date('2026-11-26T12:00:00.000Z'),
  });

  it('matches a replay of the same request, even with another amount format or key order', () => {
    expect(stored.matchesPayload(computePayloadHash({ ...fields }))).toBe(true);
    expect(stored.matchesPayload(computePayloadHash({ ...fields, money: brl('25') }))).toBe(true);
  });

  it.each([
    ['providerId', { providerId: 'provider-b' }],
    ['externalTransactionId', { externalTransactionId: 'transaction-124' }],
    ['playerId', { playerId: 'player-2' }],
    ['walletId', { walletId: 'wallet-2' }],
    ['roundId', { roundId: 'round-988' }],
    ['gameId', { gameId: 'other-game' }],
    ['kind', { kind: WagerTransactionKind.Win }],
    ['money amount', { money: brl('26.00') }],
    ['money currency', { money: Money.from({ amount: '25.00', currency: 'USD' }) }],
    ['added reference', { referenceExternalTransactionId: 'bet-1' }],
  ] as const)('is a conflict when only the %s differs', (_field, change) => {
    expect(stored.matchesPayload(computePayloadHash({ ...fields, ...change }))).toBe(false);
  });
});
