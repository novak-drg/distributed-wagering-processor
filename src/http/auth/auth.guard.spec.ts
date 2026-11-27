import { describe, expect, it } from 'bun:test';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard, principalOf } from './auth.guard.ts';
import { UnauthenticatedError } from './auth-errors.ts';
import type { AuthenticationRequest, Authenticator } from './authenticator.ts';
import type { Principal } from './principal.ts';
import { Public } from './public.decorator.ts';

class OpenController {
  @Public()
  open(): void {}

  closed(): void {}
}

@Public()
class PublicController {
  anything(): void {}
}

/** Accepts only `authorization: Bearer good`, as client-a bound to provider-a. */
class FakeAuthenticator implements Authenticator {
  readonly seen: AuthenticationRequest[] = [];

  async authenticate(request: AuthenticationRequest): Promise<Principal> {
    this.seen.push(request);
    if (request.headers.authorization !== 'Bearer good') {
      throw new UnauthenticatedError();
    }
    return { subject: 'client-a', providerId: 'provider-a' };
  }
}

function httpContext(
  handler: (...args: never[]) => unknown,
  controller: abstract new (...args: never[]) => unknown,
  request: object,
  type = 'http',
): ExecutionContext {
  return {
    getType: () => type,
    getHandler: () => handler,
    getClass: () => controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function setup() {
  const authenticator = new FakeAuthenticator();
  return { authenticator, guard: new AuthGuard(new Reflector(), authenticator) };
}

describe('AuthGuard', () => {
  it('lets a @Public() route through without calling the authenticator', async () => {
    const { authenticator, guard } = setup();
    const request = { headers: {} };
    const route = OpenController.prototype.open;
    expect(await guard.canActivate(httpContext(route, OpenController, request))).toBe(true);
    expect(authenticator.seen).toHaveLength(0);
    expect(() => principalOf(request)).toThrow(Error);
  });

  it('honours @Public() on the controller class', async () => {
    const { authenticator, guard } = setup();
    const route = PublicController.prototype.anything;
    const context = httpContext(route, PublicController, { headers: {} });
    expect(await guard.canActivate(context)).toBe(true);
    expect(authenticator.seen).toHaveLength(0);
  });

  it('refuses a guarded route when the authenticator refuses', async () => {
    const { guard } = setup();
    const route = OpenController.prototype.closed;
    const context = httpContext(route, OpenController, { headers: {} });
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it('attaches the principal to the request of a guarded route', async () => {
    const { authenticator, guard } = setup();
    const request = { headers: { authorization: 'Bearer good' } };
    const route = OpenController.prototype.closed;
    expect(await guard.canActivate(httpContext(route, OpenController, request))).toBe(true);
    expect(principalOf(request)).toEqual({ subject: 'client-a', providerId: 'provider-a' });
    expect(authenticator.seen).toEqual([{ headers: request.headers }]);
  });

  it('refuses a context that is not HTTP', async () => {
    const { guard } = setup();
    const route = OpenController.prototype.closed;
    const context = httpContext(route, OpenController, {}, 'rpc');
    await expect(guard.canActivate(context)).rejects.toBeInstanceOf(UnauthenticatedError);
  });
});
