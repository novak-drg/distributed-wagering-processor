import { RequestValidationError } from '../http-errors.ts';
import { ProviderAccessDeniedError } from './auth-errors.ts';
import type { Principal } from './principal.ts';

/**
 * True unless the principal is bound to a provider other than `providerId`. A principal bound to
 * no provider (the anonymous one) may act for any provider.
 */
export function canAccessProvider(principal: Principal, providerId: string): boolean {
  return principal.providerId === undefined || principal.providerId === providerId;
}

/** Throws ProviderAccessDeniedError when canAccessProvider is false. */
export function assertProviderAccess(principal: Principal, providerId: string): void {
  if (!canAccessProvider(principal, providerId)) {
    throw new ProviderAccessDeniedError();
  }
}

/**
 * A caller bound to a provider may only use idempotency keys of its own namespace, "<providerId>:".
 * Keys are unique across providers, so without this rule one provider could take a key another one
 * will need. A caller bound to no provider (the anonymous one) is not restricted.
 */
export function assertIdempotencyKeyNamespace(principal: Principal, idempotencyKey: string): void {
  if (
    principal.providerId !== undefined &&
    !idempotencyKey.startsWith(`${principal.providerId}:`)
  ) {
    throw new RequestValidationError([
      {
        field: 'Idempotency-Key',
        message: 'must start with the provider id of the caller followed by ":"',
      },
    ]);
  }
}
