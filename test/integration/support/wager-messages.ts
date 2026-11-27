import { markGeneratedAmounts, markGeneratedTexts, newId } from './fixtures.ts';

// The WagerTransactionRequested message of the challenge (section 10), as it travels on the queue:
// plain JSON, money as strings.

export interface WagerMessageData {
  providerId: string;
  externalTransactionId: string;
  idempotencyKey: string;
  playerId: string;
  walletId: string;
  roundId: string;
  gameId: string;
  kind: string;
  money: { amount: string; currency: string };
  referenceExternalTransactionId?: string;
}

export interface WagerMessage {
  messageId: string;
  type: string;
  occurredAt: string;
  data: WagerMessageData;
}

export interface WagerMessageOverrides {
  messageId?: string;
  type?: string;
  occurredAt?: string;
  /** Merged into the default data; idempotencyKey follows providerId and externalTransactionId. */
  data?: Partial<WagerMessageData>;
}

/**
 * A message for `wallet`: a BET of 25.00 BRL by provider-a on round-987 of fortune-chimp, with a
 * new messageId (`msg-<uuid>`) and externalTransactionId (`ext-<uuid>`), and the key
 * `{providerId}:{externalTransactionId}`, unless overridden.
 */
export function wagerMessage(
  wallet: { readonly id: string; readonly playerId: string },
  overrides: WagerMessageOverrides = {},
): WagerMessage {
  const providerId = overrides.data?.providerId ?? 'provider-a';
  const externalTransactionId = overrides.data?.externalTransactionId ?? `ext-${newId()}`;
  const message: WagerMessage = {
    messageId: overrides.messageId ?? `msg-${newId()}`,
    type: overrides.type ?? 'WagerTransactionRequested',
    occurredAt: overrides.occurredAt ?? new Date().toISOString(),
    data: {
      providerId,
      externalTransactionId,
      idempotencyKey: `${providerId}:${externalTransactionId}`,
      playerId: wallet.playerId,
      walletId: wallet.id,
      roundId: 'round-987',
      gameId: 'fortune-chimp',
      kind: 'BET',
      money: { amount: '25.00', currency: 'BRL' },
      ...overrides.data,
    },
  };
  markGeneratedTexts(message.data.playerId, message.data.idempotencyKey);
  markGeneratedAmounts(message.data.money.amount);
  return message;
}

/** The message as the body of an SQS send. */
export function wagerMessageBody(
  wallet: { readonly id: string; readonly playerId: string },
  overrides: WagerMessageOverrides = {},
): string {
  return JSON.stringify(wagerMessage(wallet, overrides));
}
