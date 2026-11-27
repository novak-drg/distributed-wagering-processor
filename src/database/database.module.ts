import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { Module } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/env.schema.ts';
import { TRANSACTION_RUNNER } from '../shared/transaction-runner.ts';
import { buildMikroOrmOptions } from './mikro-orm.config.ts';
import { MikroOrmTransactionRunner } from './mikro-orm-transaction-runner.ts';

@Module({
  imports: [
    MikroOrmModule.forRootAsync({
      driver: PostgreSqlDriver,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => buildMikroOrmOptions(config),
    }),
  ],
  providers: [
    MikroOrmTransactionRunner,
    { provide: TRANSACTION_RUNNER, useExisting: MikroOrmTransactionRunner },
  ],
  exports: [MikroOrmTransactionRunner, TRANSACTION_RUNNER],
})
export class DatabaseModule {}
