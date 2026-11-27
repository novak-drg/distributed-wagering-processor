import { type CanActivate, type ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UnauthenticatedError } from './auth-errors.ts';
import { AUTHENTICATOR, type AuthenticationRequest, type Authenticator } from './authenticator.ts';
import type { Principal } from './principal.ts';
import { IS_PUBLIC_KEY } from './public.decorator.ts';

const principals = new WeakMap<object, Principal>();

/** The principal the AuthGuard attached to this request. Throws on a route it did not guard. */
export function principalOf(request: object): Principal {
  const principal = principals.get(request);
  if (principal === undefined) {
    throw new Error('no principal on this request: the route is public or not guarded');
  }
  return principal;
}

/**
 * Global guard: authenticates every route not marked @Public() and attaches the Principal to the
 * request, where principalOf() reads it.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(AUTHENTICATOR) private readonly authenticator: Authenticator,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean | undefined>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic === true) {
      return true;
    }
    // Only HTTP requests carry credentials; anything else is refused rather than let through.
    if (context.getType() !== 'http') {
      throw new UnauthenticatedError();
    }
    const request = context.switchToHttp().getRequest<AuthenticationRequest & object>();
    const principal = await this.authenticator.authenticate({ headers: request.headers });
    principals.set(request, principal);
    return true;
  }
}
