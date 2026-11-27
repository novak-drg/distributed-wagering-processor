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
