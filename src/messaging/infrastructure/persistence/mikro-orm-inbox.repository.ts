import { Injectable } from '@nestjs/common';
import { MikroOrmTransactionRunner } from '../../../database/mikro-orm-transaction-runner.ts';
import { assertTextArgument } from '../../../database/storable-text.ts';
import { ConcurrentModificationError } from '../../../shared/errors.ts';
import { isStorableText } from '../../../shared/storable-text.ts';
import type { InboxMessage } from '../../domain/inbox-message.ts';
import type { InboxRepository } from '../../domain/inbox-repository.ts';
import { inboxMessageFromRow, inboxMessageToRow } from './inbox-message.mapper.ts';
import { InboxMessageRecord } from './inbox-message.record.ts';

/**
 * InboxRepository with explicit statements, so each one runs where it is called: no persist or
 * flush. Reads bypass the identity map, because writes never go through the Unit of Work.
 */
@Injectable()
export class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly runner: MikroOrmTransactionRunner) {}

  async insertIfAbsent(message: InboxMessage): Promise<boolean> {
    const em = this.runner.transactionalEntityManager();
    // Under READ COMMITTED a concurrent insert of the same key waits for the first transaction:
    // it inserts nothing if that one commits, and inserts if it rolls back.
    const result = await em
      .createQueryBuilder(InboxMessageRecord)
      .insert(inboxMessageToRow(message))
      .onConflict(['consumerName', 'messageId'])
      .ignore()
      .execute('run');
    return result.affectedRows === 1;
  }

  async find(consumerName: string, messageId: string): Promise<InboxMessage | undefined> {
    assertTextArgument(consumerName, 'consumerName');
    assertTextArgument(messageId, 'messageId');
    // No row can hold a text the database cannot store, so there is nothing to look for.
    if (!isStorableText(consumerName) || !isStorableText(messageId)) {
      return undefined;
    }
    const em = this.runner.entityManager();
    const row = await em.findOne(
      InboxMessageRecord,
      { consumerName, messageId },
      { disableIdentityMap: true },
    );
    return row === null ? undefined : inboxMessageFromRow(row);
  }

  async markProcessed(message: InboxMessage): Promise<void> {
    const em = this.runner.transactionalEntityManager();
    const { processedAt } = message;
    if (processedAt === undefined) {
      throw new Error('the inbox message is not marked as processed');
    }
    // The keys go through the same text check as an insert, so a text the columns would not keep
    // unchanged fails here instead of matching nothing.
    const { consumerName, messageId } = inboxMessageToRow(message);
    const updated = await em.nativeUpdate(
      InboxMessageRecord,
      { consumerName, messageId, processedAt: null },
      { processedAt },
    );
    if (updated !== 1) {
      throw new ConcurrentModificationError(
        'the inbox message is missing or was already processed',
      );
    }
  }
}
