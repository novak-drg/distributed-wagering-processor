import { describe, expect, it } from 'bun:test';
import { validate } from '../src/http/validation.ts';
import { wagerTransactionMessageSchema } from '../src/wagering/messaging/wager-transaction-message.schema.ts';
import {
  assertValidMessage,
  exampleMessage,
  exampleSends,
  parseExampleArguments,
  UsageError,
} from './send-example-message.ts';

const WALLET = '0192f291-27dd-7d3f-8071-5f8685deef37';
const NOW = new Date('2026-07-29T15:00:00.000Z');

/** Ids id-1, id-2, ... in the order they are asked for. */
function sequentialIds(): () => string {
  let next = 0;
  return () => {
    next += 1;
    return `id-${next}`;
  };
}

function messageFor(args: readonly string[]) {
  return exampleMessage(parseExampleArguments(args), sequentialIds(), NOW);
}

describe('parseExampleArguments', () => {
  it('fills every default', () => {
    expect(parseExampleArguments(['--wallet', WALLET, '--player', 'player-1'])).toEqual({
      walletId: WALLET,
      playerId: 'player-1',
      kind: 'BET',
      amount: '25.00',
      currency: 'BRL',
      providerId: 'provider-a',
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      repeat: 1,
    });
  });

  it('reads every option', () => {
    const args = parseExampleArguments([
      '--wallet',
      WALLET,
      '--player',
      'player-1',
      '--kind',
      'REFUND',
      '--amount',
      '10.50',
      '--currency',
      'USD',
      '--provider',
      'provider-b',
      '--external',
      'refund-1',
      '--reference',
      'bet-1',
      '--round',
      'round-1',
      '--game',
      'game-1',
      '--repeat',
      '3',
    ]);

    expect(args).toEqual({
      walletId: WALLET,
      playerId: 'player-1',
      kind: 'REFUND',
      amount: '10.50',
      currency: 'USD',
      providerId: 'provider-b',
      externalTransactionId: 'refund-1',
      referenceExternalTransactionId: 'bet-1',
      roundId: 'round-1',
      gameId: 'game-1',
      repeat: 3,
    });
  });

  it.each([
    ['an unknown option', ['--wallet', WALLET, '--player', 'p', '--amout', '1.00']],
    ['a missing wallet', ['--player', 'p']],
    ['a missing player', ['--wallet', WALLET]],
    ['a repeat of 0', ['--wallet', WALLET, '--player', 'p', '--repeat', '0']],
    ['a repeat of 11', ['--wallet', WALLET, '--player', 'p', '--repeat', '11']],
    ['a repeat that is not an integer', ['--wallet', WALLET, '--player', 'p', '--repeat', '1.5']],
    ['a positional argument', ['--wallet', WALLET, '--player', 'p', 'extra']],
  ])('refuses %s', (_label, args) => {
    expect(() => parseExampleArguments(args)).toThrow(UsageError);
  });

  it('refuses a reference on a BET, naming the option and the rule', () => {
    const run = () =>
      parseExampleArguments(['--wallet', WALLET, '--player', 'p', '--reference', 'bet-secret-1']);

    expect(run).toThrow(UsageError);
    expect(run).toThrow('--reference is not allowed with --kind BET: a BET takes no reference');
    expect(run).not.toThrow(/bet-secret-1/);
    expect(() =>
      parseExampleArguments([
        '--wallet',
        WALLET,
        '--player',
        'p',
        '--kind',
        'BET',
        '--reference',
        'x',
      ]),
    ).toThrow(UsageError);
  });

  it.each(['REFUND', 'ROLLBACK'])('refuses a %s without a reference', (kind) => {
    const run = () => parseExampleArguments(['--wallet', WALLET, '--player', 'p', '--kind', kind]);

    expect(run).toThrow(UsageError);
    expect(run).toThrow(
      `--reference is required with --kind ${kind}: REFUND and ROLLBACK name the transaction they reverse`,
    );
  });

  it.each([
    ['WIN', true],
    ['LOSS', true],
    ['WIN', false],
    ['LOSS', false],
    ['REFUND', true],
    ['ROLLBACK', true],
  ])('accepts a %s with a reference: %p', (kind, withReference) => {
    const args = ['--wallet', WALLET, '--player', 'p', '--kind', kind];

    expect(() =>
      parseExampleArguments(withReference ? [...args, '--reference', 'bet-1'] : args),
    ).not.toThrow();
  });
});

describe('exampleMessage', () => {
  it('builds a message the consumer accepts, with the key of the provider pattern', () => {
    const message = messageFor(['--wallet', WALLET, '--player', 'player-1']);

    expect(message).toEqual({
      messageId: 'id-1',
      type: 'WagerTransactionRequested',
      occurredAt: '2026-07-29T15:00:00.000Z',
      data: {
        providerId: 'provider-a',
        externalTransactionId: 'demo-id-2',
        idempotencyKey: 'provider-a:demo-id-2',
        playerId: 'player-1',
        walletId: WALLET,
        roundId: 'round-987',
        gameId: 'fortune-chimp',
        kind: 'BET',
        money: { amount: '25.00', currency: 'BRL' },
      },
    });
    expect(validate(wagerTransactionMessageSchema, message, 'message').success).toBe(true);
    expect(() => assertValidMessage(message)).not.toThrow();
  });

  it('builds a reversal the consumer accepts, with the given external id', () => {
    const message = messageFor([
      ...['--wallet', WALLET, '--player', 'player-1', '--kind', 'ROLLBACK'],
      ...['--external', 'rollback-1', '--reference', 'bet-1'],
    ]);

    expect(message.data).toMatchObject({
      externalTransactionId: 'rollback-1',
      idempotencyKey: 'provider-a:rollback-1',
      kind: 'ROLLBACK',
      referenceExternalTransactionId: 'bet-1',
    });
    expect(validate(wagerTransactionMessageSchema, message, 'message').success).toBe(true);
  });

  it('refuses before sending what the consumer would dead-letter, naming field and rule only', () => {
    const message = messageFor([
      ...['--wallet', WALLET, '--player', 'player-1'],
      ...['--amount', '25', '--kind', 'OPENING'],
    ]);

    expect(() => assertValidMessage(message)).toThrow(UsageError);
    expect(() => assertValidMessage(message)).toThrow(/data\.kind: .*; data\.money: /);
    expect(() => assertValidMessage(message)).not.toThrow(/OPENING/);
  });
});

describe('exampleSends', () => {
  it('sends the same body once per copy, grouped by wallet, each with its own deduplication id', () => {
    const message = messageFor(['--wallet', WALLET, '--player', 'player-1']);

    const sends = exampleSends('http://queue', message, 3, 'correlation-1');

    expect(sends.map((send) => send.MessageDeduplicationId)).toEqual([
      'id-1',
      'id-1-copy-2',
      'id-1-copy-3',
    ]);
    for (const send of sends) {
      expect(send).toEqual({
        QueueUrl: 'http://queue',
        MessageBody: JSON.stringify(message),
        MessageGroupId: WALLET,
        MessageDeduplicationId: expect.any(String),
        MessageAttributes: { correlationId: { DataType: 'String', StringValue: 'correlation-1' } },
      });
    }
  });

  it('sends one message with the messageId as deduplication id by default', () => {
    const message = messageFor(['--wallet', WALLET, '--player', 'player-1']);

    expect(
      exampleSends('http://queue', message, 1, 'c').map((send) => send.MessageDeduplicationId),
    ).toEqual(['id-1']);
  });
});
