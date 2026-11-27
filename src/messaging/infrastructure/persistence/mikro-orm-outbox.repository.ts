import { LockMode, QueryOrder, type QueryResult } from '@mikro-orm/core';
import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { ConcurrentModificationError } from '../../../shared/errors.ts';
import type { OutboxMessage } from '../../domain/outbox-message.ts';
import type { OutboxRepository } from '../../domain/outbox-repository.ts';
import { outboxMessageFromRow, outboxMessageToRow } from './outbox-message.mapper.ts';
import { OutboxMessageRecord } from './outbox-message.record.ts';

/** One VALUES row of updateAll, cast to the column types: a NULL alone would be text. */
const UPDATE_VALUES_ROW = '(?::uuid, ?::integer, ?::timestamptz(3), ?::timestamptz(3))';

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

  async updateAll(messages: readonly OutboxMessage[]): Promise<void> {
    // Taken before the empty check, so a call outside a transaction always fails loudly.
    const em = this.runner.transactionalEntityManager();
    if (messages.length === 0) {
      return;
    }
    // One statement for the whole batch: one round trip instead of one per message.
    const values = messages.map(() => UPDATE_VALUES_ROW).join(', ');
    const params = messages.flatMap((message) => {
      const row = outboxMessageToRow(message);
      return [row.id, row.attempts, row.nextAttemptAt, row.publishedAt];
    });
    const result = await em.execute<QueryResult>(
      'UPDATE outbox_messages AS o' +
        ' SET attempts = v.attempts, next_attempt_at = v.next_attempt_at, published_at = v.published_at' +
        ` FROM (VALUES ${values}) AS v (id, attempts, next_attempt_at, published_at)` +
        ' WHERE o.id = v.id AND o.published_at IS NULL',
      params,
      'run',
    );
    if (result.affectedRows !== messages.length) {
      throw new ConcurrentModificationError('an outbox message is missing or already published');
    }
  }
}
