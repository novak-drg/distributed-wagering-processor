import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { AnonymousAuthenticator, type Authenticator } from './authenticator.ts';
import { OidcAuthenticator, remoteKeySet } from './oidc-authenticator.ts';

/** The authentication settings of the configuration (AppConfig['auth']). */
export type AuthenticationSettings =
  | { readonly mode: 'anonymous' }
  | {
      readonly mode: 'oidc';
      readonly issuer: string;
      readonly audience: string;
      readonly jwksUrl: string;
    };

/** The authenticator the configuration asks for. No network call happens here. */
export function createAuthenticator(
  settings: AuthenticationSettings,
  logger: ApplicationLogger,
): Authenticator {
  return settings.mode === 'oidc'
    ? new OidcAuthenticator(
        remoteKeySet(settings.jwksUrl),
        { issuer: settings.issuer, audience: settings.audience },
        logger,
      )
    : new AnonymousAuthenticator();
}

/** What the startup line says about the settings: the mode, and for oidc the issuer and audience. */
export function authenticationLogFields(
  settings: AuthenticationSettings,
): Readonly<Record<string, string>> {
  return settings.mode === 'oidc'
    ? { mode: settings.mode, issuer: settings.issuer, audience: settings.audience }
    : { mode: settings.mode };
}
