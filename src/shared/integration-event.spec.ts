import { describe, expect, it } from 'bun:test';
import { type EventContext, IntegrationEvent } from './integration-event.ts';
import { Money, type MoneyProps } from './money.ts';

interface SampleRecordedData {
  walletId: string;
  money: MoneyProps;
}

class SampleRecorded extends IntegrationEvent<SampleRecordedData> {
  readonly eventType = 'SampleRecorded';
  readonly version = 1;

  static from(walletId: string, money: Money, ctx: EventContext): SampleRecorded {
    return new SampleRecorded({
      ...ctx,
      aggregateId: walletId,
      data: { walletId, money: money.toJSON() },
    });
  }
}

const context: EventContext = {
  eventId: 'event-1',
  correlationId: 'correlation-1',
  causationId: 'message-1',
  occurredAt: new Date('2026-11-26T12:34:56.789Z'),
};

const money = Money.from({ amount: '25.00', currency: 'BRL' });

describe('IntegrationEvent', () => {
  it('serializes the section 11 envelope with an ISO-8601 occurredAt', () => {
    const event = SampleRecorded.from('wallet-1', money, context);

    expect(event.toJSON()).toEqual({
      eventId: 'event-1',
      eventType: 'SampleRecorded',
      aggregateId: 'wallet-1',
      correlationId: 'correlation-1',
      causationId: 'message-1',
      occurredAt: '2026-11-26T12:34:56.789Z',
      version: 1,
      data: { walletId: 'wallet-1', money: { amount: '25.00', currency: 'BRL' } },
    });
  });

  it('omits causationId when it is absent', () => {
    const { causationId: _omitted, ...withoutCausation } = context;
    const json = SampleRecorded.from('wallet-1', money, withoutCausation).toJSON();

    expect('causationId' in json).toBe(false);
    expect(JSON.stringify(json)).not.toContain('causationId');
  });

  it('omits causationId when it is explicitly undefined', () => {
    const event = SampleRecorded.from('wallet-1', money, { ...context, causationId: undefined });

    expect('causationId' in event.toJSON()).toBe(false);
  });

  it('carries money as decimal strings in the stringified payload', () => {
    const payload = JSON.stringify(SampleRecorded.from('wallet-1', money, context));

    expect(payload).toContain('"money":{"amount":"25.00","currency":"BRL"}');
    expect(payload).toContain('"occurredAt":"2026-11-26T12:34:56.789Z"');
  });

  it('keeps its own copy of occurredAt and returns copies', () => {
    const occurredAt = new Date(context.occurredAt);
    const event = SampleRecorded.from('wallet-1', money, { ...context, occurredAt });

    occurredAt.setTime(0);
    expect(event.occurredAt).toEqual(context.occurredAt);
    expect(event.toJSON().occurredAt).toBe('2026-11-26T12:34:56.789Z');

    event.occurredAt.setTime(0);
    expect(event.occurredAt).toEqual(context.occurredAt);
    expect(event.toJSON().occurredAt).toBe('2026-11-26T12:34:56.789Z');
  });

  it('exposes the envelope fields and keeps the date as a Date', () => {
    const event = SampleRecorded.from('wallet-1', money, context);

    expect(event).toBeInstanceOf(IntegrationEvent);
    expect(event.eventType).toBe('SampleRecorded');
    expect(event.version).toBe(1);
    expect(event.aggregateId).toBe('wallet-1');
    expect(event.occurredAt).toBeInstanceOf(Date);
    expect(event.occurredAt.getTime()).toBe(context.occurredAt.getTime());
  });
});
