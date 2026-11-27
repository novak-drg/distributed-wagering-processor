import { type DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from './config/config.module.ts';
import type { AppConfig } from './config/env.schema.ts';
import { DatabaseModule } from './database/database.module.ts';
import { HttpModule } from './http/http.module.ts';
import { SqsModule } from './messaging/sqs/sqs.module.ts';
import { MetricsModule } from './observability/metrics/metrics.module.ts';
import { ObservabilityModule } from './observability/observability.module.ts';
import { PlatformModule } from './platform/platform.module.ts';
import { WageringModule } from './wagering/wagering.module.ts';
import { WalletModule } from './wallet/wallet.module.ts';
import { WorkersModule, WorkersOptionsModule } from './workers/workers.module.ts';

@Module({})
// biome-ignore lint/complexity/noStaticOnlyClass: Nest dynamic modules are declared as classes with a static factory.
export class AppModule {
  static forRoot(config: AppConfig): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(config),
        WorkersOptionsModule,
        DatabaseModule,
        SqsModule,
        ObservabilityModule,
        PlatformModule,
        MetricsModule,
        HttpModule,
        WalletModule,
        WageringModule,
        WorkersModule,
      ],
    };
  }
}
