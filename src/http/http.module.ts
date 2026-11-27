import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AuthGuard } from './auth/auth.guard.ts';
import { AnonymousAuthenticator, AUTHENTICATOR } from './auth/authenticator.ts';
import { ApiExceptionFilter } from './exception.filter.ts';

/**
 * The HTTP layer shared by every controller: the global exception filter, the global AuthGuard
 * and the authenticator it calls (anonymous until an identity provider is plugged in).
 */
@Module({
  providers: [
    { provide: AUTHENTICATOR, useClass: AnonymousAuthenticator },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_FILTER, useClass: ApiExceptionFilter },
  ],
  exports: [AUTHENTICATOR],
})
export class HttpModule {}
