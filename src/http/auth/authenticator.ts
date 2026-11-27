import type { Principal } from './principal.ts';

/** What an authenticator may read from a request. */
export interface AuthenticationRequest {
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}

/**
 * Turns a request into a Principal, or throws UnauthenticatedError. This is the extension point
 * where an identity provider (OIDC token validation) plugs in.
 */
export interface Authenticator {
  authenticate(request: AuthenticationRequest): Promise<Principal>;
}

export const AUTHENTICATOR = Symbol('Authenticator');

/** No authentication: every request is the anonymous principal, bound to no provider. */
export class AnonymousAuthenticator implements Authenticator {
  async authenticate(): Promise<Principal> {
    return { subject: 'anonymous' };
  }
}
