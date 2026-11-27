import { LockMode, QueryOrder } from '@mikro-orm/core';
import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { ConcurrentModificationError } from '../../../shared/errors.ts';
import type { OutboxMessage } from '../../domain/outbox-message.ts';
import type { OutboxRepository } from '../../domain/outbox-repository.ts';
import { outboxMessageFromRow, outboxMessageToRow } from './outbox-message.mapper.ts';
import { OutboxMessageRecord } from './outbox-message.record.ts';

/**
 * OutboxRepository with explicit statements, so each one runs where it is called: no persist or
 * flush. Reads bypass the identity map, because writes never go through the Unit of Work.
 */
@Injectable()
export class MikroOrmOutboxRepository implements OutboxRepository {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async insertAll(messages: readonly OutboxMessage[]): Promise<void> {
    // Taken before the empty check, so a call outside a transaction always fails loudly.
    const em = this.runner.transactionalEntityManager();
    if (messages.length === 0) {
      return;
    }
    await em.insertMany(OutboxMessageRecord, messages.map(outboxMessageToRow));
  }

  async claimDue(now: Date, limit: number): Promise<OutboxMessage[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new RangeError('limit must be an integer of at least 1');
    }
    // The claimed rows stay locked until this transaction ends.
    const em = this.runner.transactionalEntityManager();
    const rows = await em.find(
      OutboxMessageRecord,
      {
        publishedAt: null,
        $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
      },
      {
        orderBy: { occurredAt: QueryOrder.ASC, id: QueryOrder.ASC },
        limit,
        // FOR UPDATE SKIP LOCKED: concurrent publishers skip each other's rows instead of waiting.
        lockMode: LockMode.PESSIMISTIC_PARTIAL_WRITE,
        disableIdentityMap: true,
      },
    );
    return rows.map(outboxMessageFromRow);
  }

  async update(message: OutboxMessage): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    const row = outboxMessageToRow(message);
    const updated = await em.nativeUpdate(
      OutboxMessageRecord,
      { id: row.id, publishedAt: null },
      { attempts: row.attempts, nextAttemptAt: row.nextAttemptAt, publishedAt: row.publishedAt },
    );
    if (updated !== 1) {
      throw new ConcurrentModificationError('the outbox message is missing or already published');
    }
  }
}
