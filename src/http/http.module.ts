import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { APP_CONFIG } from '../config/config.module.ts';
import type { AppConfig } from '../config/env.schema.ts';
import { type AppLogger, LOGGER } from '../observability/logging/logger.ts';
import { AuthGuard } from './auth/auth.guard.ts';
import { AUTHENTICATOR } from './auth/authenticator.ts';
import { authenticationLogFields, createAuthenticator } from './auth/create-authenticator.ts';
import { ApiExceptionFilter } from './exception.filter.ts';

/**
 * The HTTP layer shared by every controller: the global exception filter, the global AuthGuard
 * and the authenticator it calls, chosen by AUTH_MODE (anonymous, or OIDC access tokens).
 */
@Module({
  providers: [
    {
      provide: AUTHENTICATOR,
      inject: [APP_CONFIG, LOGGER],
      useFactory: (config: AppConfig, logger: AppLogger) => {
        const authenticator = createAuthenticator(config.auth, logger);
        logger.info(authenticationLogFields(config.auth), 'authentication configured');
        return authenticator;
      },
    },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
  exports: [AUTHENTICATOR],
})
export class HttpModule {}
