import { Module } from '@nestjs/common';
import { DatabaseModule } from '../../../database/database.module.ts';
import { LEDGER_READER } from '../../domain/ledger-reader.ts';
import { WALLET_REPOSITORY } from '../../domain/wallet-repository.ts';
import { MikroOrmLedgerReader } from './mikro-orm-ledger-reader.ts';
import { MikroOrmWalletRepository } from './mikro-orm-wallet.repository.ts';

@Module({
  imports: [DatabaseModule],
  providers: [
    MikroOrmWalletRepository,
    { provide: WALLET_REPOSITORY, useExisting: MikroOrmWalletRepository },
    MikroOrmLedgerReader,
    { provide: LEDGER_READER, useExisting: MikroOrmLedgerReader },
  ],
  exports: [WALLET_REPOSITORY, LEDGER_READER],
})
export class WalletPersistenceModule {}
