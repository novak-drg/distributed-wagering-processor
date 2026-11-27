import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.ts';
import { METRICS, type Metrics } from '../../../shared/metrics.ts';
import { LEDGER_READER } from '../../domain/ledger-reader.ts';
import { WALLET_REPOSITORY } from '../../domain/wallet-repository.ts';
import { LockTimingWalletRepository } from './lock-timing-wallet.repository.ts';
import { MikroOrmLedgerReader } from './mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from './mikro-orm-wallet.repository.ts';

/** WALLET_REPOSITORY is the MikroORM repository with its row locks timed; METRICS is global. */
@Module({
  imports: [DatabaseModule],
  providers: [
    MikroOrmWalletRepository,
    {
      provide: WALLET_REPOSITORY,
      inject: [MikroOrmWalletRepository, METRICS],
      useFactory: (repository: MikroOrmWalletRepository, metrics: Metrics) =>
        new LockTimingWalletRepository(repository, metrics),
    },
    MikroOrmLedgerReader,
    { provide: LEDGER_READER, useExisting: MikroOrmLedgerReader },
  ],
  exports: [WALLET_REPOSITORY, LEDGER_READER],
})
export class WalletPersistenceModule {}
