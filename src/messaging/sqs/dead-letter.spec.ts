import { describe, expect, it } from 'bun:test';
import {
  DEAD_LETTER_DETAIL_MAX_LENGTH,
  type DeadLetterSource,
  deadLetterMessage,
} from './dead-letter.ts';

const DLQ_URL = 'http://sqs.local/000000000000/wager-transactions-dlq.fifo';
const AT = new Date('2026-11-27T12:00:00.000Z');

const SOURCE: DeadLetterSource = {
  brokerMessageId: '5fea7756-0ea4-451a-a703-a558b933e274',
  body: '{"messageId":"msg-123"}',
  groupId: 'wallet-1',
  receiveCount: 3,
  correlationId: 'correlation-1',
  queueName: 'wager-transactions.fifo',
};

describe('deadLetterMessage', () => {
  it('copies the body and the group, deduplicated by the source MessageId, with every attribute', () => {
    expect(
      deadLetterMessage(DLQ_URL, SOURCE, 'INVALID_COMMAND', 'BET does not take a reference', AT),
    ).toEqual({
      QueueUrl: DLQ_URL,
      MessageBody: SOURCE.body,
      MessageGroupId: 'wallet-1',
      MessageDeduplicationId: SOURCE.brokerMessageId,
      MessageAttributes: {
        deadLetterReason: { DataType: 'String', StringValue: 'INVALID_COMMAND' },
        deadLetterDetail: { DataType: 'String', StringValue: 'BET does not take a reference' },
        sourceMessageId: { DataType: 'String', StringValue: SOURCE.brokerMessageId },
        sourceQueue: { DataType: 'String', StringValue: 'wager-transactions.fifo' },
        receiveCount: { DataType: 'Number', StringValue: '3' },
        correlationId: { DataType: 'String', StringValue: 'correlation-1' },
        deadLetteredAt: { DataType: 'String', StringValue: '2026-11-27T12:00:00.000Z' },
      },
    });
  });

  it('leaves the detail out when there is none or it is empty', () => {
    for (const detail of [undefined, '']) {
      const input = deadLetterMessage(DLQ_URL, SOURCE, 'WALLET_NOT_FOUND', detail, AT);

      expect(input.MessageAttributes).not.toHaveProperty('deadLetterDetail');
      expect(Object.keys(input.MessageAttributes ?? {})).toHaveLength(6);
    }
  });

  it('keeps a detail of the maximum length and cuts a longer one', () => {
    const exact = 'a'.repeat(DEAD_LETTER_DETAIL_MAX_LENGTH);
    const longer = `${exact}tail`;

    expect(
      deadLetterMessage(DLQ_URL, SOURCE, 'INVALID_MESSAGE', exact, AT).MessageAttributes
        ?.deadLetterDetail?.StringValue,
    ).toBe(exact);
    expect(
      deadLetterMessage(DLQ_URL, SOURCE, 'INVALID_MESSAGE', longer, AT).MessageAttributes
        ?.deadLetterDetail?.StringValue,
    ).toBe(exact);
    expect(DEAD_LETTER_DETAIL_MAX_LENGTH).toBe(1024);
  });

  it('never cuts a surrogate pair in half', () => {
    const detail = `${'a'.repeat(DEAD_LETTER_DETAIL_MAX_LENGTH - 1)}\u{1F600}tail`;

    const cut = deadLetterMessage(DLQ_URL, SOURCE, 'INVALID_MESSAGE', detail, AT).MessageAttributes
      ?.deadLetterDetail?.StringValue;

    expect(cut).toBe('a'.repeat(DEAD_LETTER_DETAIL_MAX_LENGTH - 1));
  });
});
