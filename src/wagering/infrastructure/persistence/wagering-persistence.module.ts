import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.ts';
import { WAGER_TRANSACTION_REPOSITORY } from '../../domain/wager-transaction-repository.ts';
import { MikroOrmWagerTransactionRepository } from './mikro-orm-wager-transaction.repository.ts';

@Module({
  imports: [DatabaseModule],
  providers: [
    MikroOrmWagerTransactionRepository,
    { provide: WAGER_TRANSACTION_REPOSITORY, useExisting: MikroOrmWagerTransactionRepository },
  ],
  exports: [WAGER_TRANSACTION_REPOSITORY],
})
export class WageringPersistenceModule {}
