import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.ts';
import { INBOX_REPOSITORY } from '../../domain/inbox-repository.ts';
import { OUTBOX_REPOSITORY } from '../../domain/outbox-repository.ts';
import { MikroOrmInboxRepository } from './mikro-orm-inbox.repository.ts';
import { MikroOrmOutboxRepository } from './mikro-orm-outbox.repository.ts';

@Module({
  imports: [DatabaseModule],
  providers: [
    MikroOrmInboxRepository,
    { provide: INBOX_REPOSITORY, useExisting: MikroOrmInboxRepository },
    MikroOrmOutboxRepository,
    { provide: OUTBOX_REPOSITORY, useExisting: MikroOrmOutboxRepository },
  ],
  exports: [INBOX_REPOSITORY, OUTBOX_REPOSITORY],
})
export class MessagingPersistenceModule {}
