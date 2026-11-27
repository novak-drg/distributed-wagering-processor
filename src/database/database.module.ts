import { MikroOrmModule } from '@mikro-orm/nestjs';
import { PostgreSqlDriver } from '@mikro-orm/postgresql';
import { Module } from '@nestjs/common';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/env.schema.ts';
import { TRANSACTION_RUNNER } from '../shared/transaction-runner.ts';
import { buildMikroOrmOptions } from './mikro-orm.config.ts';
import {
  DEFAULT_TRANSACTION_RUNNER_OPTIONS,
  MikroOrmTransactionRunner,
  TRANSACTION_RUNNER_OPTIONS,
} from './mikro-orm-transaction-runner.ts';

@Module({
  imports: [
    MikroOrmModule.forRootAsync({
      driver: PostgreSqlDriver,
      inject: [APP_CONFIG],
      useFactory: (config: AppConfig) => buildMikroOrmOptions(config),
    }),
  ],
  providers: [
    { provide: TRANSACTION_RUNNER_OPTIONS, useValue: DEFAULT_TRANSACTION_RUNNER_OPTIONS },
    MikroOrmTransactionRunner,
    { provide: TRANSACTION_RUNNER, useExisting: MikroOrmTransactionRunner },
  ],
  exports: [MikroOrmTransactionRunner, TRANSACTION_RUNNER],
})
export class DatabaseModule {}
