/** No valid identity on the request. Mapped to 401 UNAUTHENTICATED. */
export class UnauthenticatedError extends Error {
  override readonly name = 'UnauthenticatedError';

  constructor() {
    super('authentication is required');
  }
}

/** The caller is bound to another provider than the one requested. Mapped to 403. */
export class ProviderAccessDeniedError extends Error {
  override readonly name = 'ProviderAccessDeniedError';

  constructor() {
    super('the caller may not act for this provider');
  }
}
