import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  errors,
  type JWTPayload,
  type JWTVerifyGetKey,
  jwtVerify,
} from 'jose';
import type { ApplicationLogger } from '../../shared/application-logger.ts';
import { TransientFailureError } from '../../shared/errors.ts';
import { INTERNAL_PROVIDER_ID } from '../../wagering/domain/wager-transaction.ts';
import { UnauthenticatedError } from './auth-errors.ts';
import type { AuthenticationRequest, Authenticator } from './authenticator.ts';
import type { Principal } from './principal.ts';

/** The claim the identity provider sets to the provider id a client acts for. */
export const PROVIDER_CLAIM = 'provider_id';

/** Provider ids a token may carry: at most 100 characters and no ":", the key namespace separator. */
export const PROVIDER_ID_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;

/** The `typ` claim of an access token; ID and refresh tokens of the same realm carry another one. */
export const ACCESS_TOKEN_TYPE = 'Bearer';

/** How long one fetch of the identity provider's keys may take. */
export const JWKS_TIMEOUT_MS = 2_000;

/** How long a failed fetch of the keys is remembered, during which no new fetch is made. */
export const KEY_FETCH_FAILURE_MEMORY_MS = 1_000;

/** The longest token accepted; anything longer is refused before it is parsed. */
export const MAX_TOKEN_LENGTH = 8_192;

/** Seconds of clock skew allowed on `exp` and `nbf`. */
export const CLOCK_TOLERANCE_SECONDS = 5;

/** `Bearer <token>`, the scheme in any case, the token in base64url characters and dots only. */
const BEARER_HEADER = new RegExp(`^Bearer ([A-Za-z0-9_.-]{1,${MAX_TOKEN_LENGTH}})$`, 'i');

/** A code worth logging: a short token, never a message. */
const LOGGABLE_CODE = /^[A-Za-z0-9_.-]{1,64}$/;

export interface OidcAuthenticatorOptions {
  /** Expected `iss`: the URL the identity provider writes in its tokens. */
  readonly issuer: string;
  /** Expected in `aud`: this API. */
  readonly audience: string;
}

/** The key set found no single key for the token's kid: a fault of the token, not of the fetch. */
function isKeySelectionError(error: unknown): boolean {
  return (
    error instanceof errors.JWKSNoMatchingKey || error instanceof errors.JWKSMultipleMatchingKeys
  );
}

/** A fetch refused without asking the identity provider, because one failed moments ago. */
class RecentFetchFailure extends Error {
  override readonly name = 'RecentFetchFailure';
  readonly code = 'RECENT_FETCH_FAILURE';

  constructor() {
    super('a fetch of the identity provider keys failed moments ago');
  }
}

/**
 * The identity provider's key set: fetched on first use, then cached (10 min) and refetched for an
 * unknown kid (at most every 30 s). A failed fetch is remembered for 1 s: meanwhile a use that needs
 * a fetch fails at once, without asking the identity provider; a use the cache answers is not affected.
 */
export function remoteKeySet(jwksUrl: string): JWTVerifyGetKey {
  let failedAt = Number.NEGATIVE_INFINITY;
  const remembersFailure = (): boolean => {
    const elapsed = Date.now() - failedAt;
    // A clock set back ends the memory instead of stretching it.
    return elapsed >= 0 && elapsed < KEY_FETCH_FAILURE_MEMORY_MS;
  };
  const keySet = createRemoteJWKSet(new URL(jwksUrl), {
    timeoutDuration: JWKS_TIMEOUT_MS,
    // Called only when the cache cannot answer: never fetched, stale, or an unknown kid.
    [customFetch]: (url, init) =>
      remembersFailure() ? Promise.reject(new RecentFetchFailure()) : fetch(url, init),
  });
  return async (protectedHeader, token) => {
    try {
      return await keySet(protectedHeader, token);
    } catch (error) {
      // A refused fetch does not restart the memory, or steady traffic would never fetch again.
      if (!isKeySelectionError(error) && !(error instanceof RecentFetchFailure)) {
        failedAt = Date.now();
      }
      throw error;
    }
  };
}

/** The key set could not resolve a key for a reason other than the token: the fetch failed. */
class IdentityProviderUnavailable extends Error {
  override readonly name = 'IdentityProviderUnavailable';

  constructor(readonly code: string) {
    super('the identity provider keys could not be fetched');
  }
}

/** The error's `code` when it is a short token, otherwise its name; never its message. */
function failureCode(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'UNKNOWN';
  }
  const { code } = error as { code?: unknown };
  if (typeof code === 'string' && LOGGABLE_CODE.test(code)) {
    return code;
  }
  return LOGGABLE_CODE.test(error.name) ? error.name : 'UNKNOWN';
}

/** The claim a claim check failed on (exp, aud, iss, nbf...), when jose names one. */
function failedClaim(error: unknown): string | undefined {
  if (!(error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired)) {
    return undefined;
  }
  return LOGGABLE_CODE.test(error.claim) ? error.claim : undefined;
}

/** Now in seconds, as jwtVerify compares `exp`. */
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

/** Whether `aud`, a text or a list, holds `audience`, as jwtVerify compares it. */
function hasAudience(aud: unknown, audience: string): boolean {
  return aud === audience || (Array.isArray(aud) && aud.includes(audience));
}

/**
 * Validates a bearer access token issued by the identity provider (RS256 signature, issuer,
 * audience, expiry, token type) and maps its provider claim to Principal.providerId. A token that
 * fails is UnauthenticatedError (401); keys that cannot be fetched are a TransientFailureError
 * (503), which a token its claims already rule out never reaches. The token is never logged.
 */
export class OidcAuthenticator implements Authenticator {
  constructor(
    private readonly keySet: JWTVerifyGetKey,
    private readonly options: OidcAuthenticatorOptions,
    private readonly logger: ApplicationLogger,
  ) {}

  async authenticate(request: AuthenticationRequest): Promise<Principal> {
    const token = this.bearerToken(request.headers.authorization);
    this.refuseByUnverifiedClaims(token);
    const payload = await this.verify(token);
    // The same checks again, on the verified claims: the early refusal accepts nothing.
    const providerId = this.providerOf(payload);
    // requiredClaims checks that sub is present, not that it is a string.
    if (typeof payload.sub !== 'string' || payload.sub === '') {
      return this.refuse('INVALID_SUBJECT_CLAIM');
    }
    return { subject: payload.sub, providerId };
  }

  private bearerToken(header: string | string[] | undefined): string {
    if (header === undefined) {
      return this.refuse('MISSING_TOKEN');
    }
    const token = typeof header === 'string' ? BEARER_HEADER.exec(header)?.[1] : undefined;
    if (token === undefined) {
      return this.refuse('MALFORMED_HEADER');
    }
    return token;
  }

  private async verify(token: string): Promise<JWTPayload> {
    // Only an error thrown while resolving the key, other than "no key for this kid", means the
    // keys could not be fetched; every other failure is the token's.
    const keys: JWTVerifyGetKey = async (protectedHeader, jws) => {
      try {
        return await this.keySet(protectedHeader, jws);
      } catch (error) {
        if (isKeySelectionError(error)) {
          throw error;
        }
        throw new IdentityProviderUnavailable(failureCode(error));
      }
    };
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: this.options.issuer,
        audience: this.options.audience,
        algorithms: ['RS256'],
        requiredClaims: ['exp', 'iat', 'sub'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      return payload;
    } catch (error) {
      if (error instanceof IdentityProviderUnavailable) {
        throw new TransientFailureError('IDENTITY_PROVIDER_UNAVAILABLE', error.code);
      }
      return this.refuse(failureCode(error), failedClaim(error));
    }
  }

  /**
   * Refuses, from the claims read before any key is fetched, a token the verification would refuse
   * anyway, so that it neither waits on the fetch nor gets a 503 when the fetch fails.
   */
  private refuseByUnverifiedClaims(token: string): void {
    let claims: JWTPayload;
    try {
      claims = decodeJwt(token);
    } catch {
      this.refuse('MALFORMED_TOKEN');
    }
    // jwtVerify's rule: exp required, a number, and later than now minus the tolerance.
    if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds() - CLOCK_TOLERANCE_SECONDS) {
      this.refuse('INVALID_EXPIRY_CLAIM');
    }
    if (claims.iss !== this.options.issuer) {
      this.refuse('INVALID_ISSUER_CLAIM');
    }
    if (!hasAudience(claims.aud, this.options.audience)) {
      this.refuse('INVALID_AUDIENCE_CLAIM');
    }
    this.providerOf(claims);
  }

  /** The provider an access token acts for; refuses another token type or provider claim. */
  private providerOf(claims: JWTPayload): string {
    if (claims.typ !== ACCESS_TOKEN_TYPE) {
      return this.refuse('INVALID_TOKEN_TYPE');
    }
    const providerId = claims[PROVIDER_CLAIM];
    // The domain keeps its own provider id for the transactions it writes itself.
    if (
      typeof providerId !== 'string' ||
      !PROVIDER_ID_PATTERN.test(providerId) ||
      providerId === INTERNAL_PROVIDER_ID
    ) {
      return this.refuse('INVALID_PROVIDER_CLAIM');
    }
    return providerId;
  }

  /** Logs why at debug (a misconfigured client in a loop would flood the log) and throws 401. */
  private refuse(code: string, claim?: string): never {
    this.logger.debug(claim === undefined ? { code } : { code, claim }, 'authentication refused');
    throw new UnauthenticatedError();
  }
}
