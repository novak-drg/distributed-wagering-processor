import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import type { AddressInfo } from 'node:net';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Global,
  HttpException,
  type INestApplication,
  type MiddlewareConsumer,
  Module,
  type NestModule,
  NotFoundException,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { z } from 'zod';
import { HttpLoggingMiddleware } from '../observability/logging/http-logging.middleware.ts';
import { createLogger, LOGGER } from '../observability/logging/logger.ts';
import {
  InsufficientFundsError,
  InvalidCommandError,
  PersistenceError,
  TransientFailureError,
} from '../shared/errors.ts';
import { type CounterName, METRICS, type MetricLabels, type Metrics } from '../shared/metrics.ts';
import { principalOf } from './auth/auth.guard.ts';
import { UnauthenticatedError } from './auth/auth-errors.ts';
import {
  AUTHENTICATOR,
  type AuthenticationRequest,
  type Authenticator,
} from './auth/authenticator.ts';
import type { Principal } from './auth/principal.ts';
import { assertProviderAccess } from './auth/provider-access.ts';
import { Public } from './auth/public.decorator.ts';
import { toErrorResponse } from './exception.filter.ts';
import { HttpModule } from './http.module.ts';
import {
  IdempotencyKeyRequiredError,
  InvalidCursorError,
  ReadinessUnavailableException,
  RequestValidationError,
} from './http-errors.ts';
import { externalTextSchema, parseWith } from './validation.ts';

const SECRET = 'secret-detail-4242';
const CAUSE_SECRET = 'cause-secret-9191';

class RecordingMetrics implements Metrics {
  readonly counters: { name: CounterName; labels?: MetricLabels }[] = [];

  increment(name: CounterName, labels?: MetricLabels): void {
    this.counters.push({ name, labels });
  }

  observe(): void {}
}

/** Accepts only `authorization: Bearer good`, as client-a bound to provider-a. */
class RefusingAuthenticator implements Authenticator {
  async authenticate(request: AuthenticationRequest): Promise<Principal> {
    if (request.headers.authorization !== 'Bearer good') {
      throw new UnauthenticatedError();
    }
    return { subject: 'client-a', providerId: 'provider-a' };
  }
}

const echoSchema = z.strictObject({ name: externalTextSchema });

@Controller('probe')
class ProbeController {
  @Public()
  @Get('public')
  open(): { ok: true } {
    return { ok: true };
  }

  @Get('guarded')
  guarded(@Req() request: object): Principal {
    return principalOf(request);
  }

  @Post('providers/:providerId')
  forProvider(@Req() request: object, @Param('providerId') providerId: string): { ok: true } {
    assertProviderAccess(principalOf(request), providerId);
    return { ok: true };
  }

  @Public()
  @Post('echo')
  echo(@Body() body: unknown): unknown {
    return parseWith(echoSchema, body);
  }

  @Public()
  @Get('param/:value')
  param(@Param('value') value: string): { length: number } {
    return { length: value.length };
  }

  @Public()
  @Get('unknown')
  unknown(): never {
    throw new Error(SECRET);
  }

  @Public()
  @Get('transient')
  transient(): never {
    throw new TransientFailureError('LOCK_TIMEOUT', '55P03');
  }

  @Public()
  @Get('persistence')
  persistence(): never {
    throw new PersistenceError({ code: '23514', constraint: 'wallets_balance_check' });
  }

  @Public()
  @Get('readiness')
  readiness(): never {
    throw new ReadinessUnavailableException({ status: 'error', checks: { postgres: 'down' } });
  }

  @Public()
  @Get('object-body')
  objectBody(): never {
    throw new ServiceUnavailableException({ status: 'error', detail: SECRET });
  }

  @Public()
  @Get('with-cause')
  withCause(): never {
    throw new Error('outer failure', {
      cause: new Error(CAUSE_SECRET, { cause: { detail: CAUSE_SECRET } }),
    });
  }

  @Public()
  @Get('multiline')
  multiline(): never {
    throw new Error(
      `first line\nsecond line ${SECRET}\n  third line ${SECRET}\nleak at 5pm ${SECRET}`,
    );
  }

  @Public()
  @Get('invalid-command')
  invalidCommand(): never {
    throw new InvalidCommandError('money must be greater than zero');
  }
}

const lines: Record<string, unknown>[] = [];
const metrics = new RecordingMetrics();

@Global()
@Module({
  providers: [
    {
      provide: LOGGER,
      useValue: createLogger(
        { logLevel: 'info', serviceName: 'probe' },
        { write: (chunk: string) => void lines.push(JSON.parse(chunk)) },
      ),
    },
    { provide: METRICS, useValue: metrics },
  ],
  exports: [LOGGER, METRICS],
})
class ProbeInfrastructureModule {}

@Module({
  imports: [ProbeInfrastructureModule, HttpModule],
  controllers: [ProbeController],
  providers: [HttpLoggingMiddleware],
})
class ProbeModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(HttpLoggingMiddleware).forRoutes('*');
  }
}

let app: INestApplication;
let baseUrl: string;

beforeAll(async () => {
  const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] })
    .overrideProvider(AUTHENTICATOR)
    .useValue(new RefusingAuthenticator())
    .compile();
  app = moduleRef.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  lines.length = 0;
  metrics.counters.length = 0;
});

async function call(
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; headers: Headers; text: string; body: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}${path}`, init);
  const text = await response.text();
  return { status: response.status, headers: response.headers, text, body: JSON.parse(text) };
}

function postJson(path: string, raw: string, headers: Record<string, string> = {}) {
  return call(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: raw,
  });
}

const errorLines = () => lines.filter((line) => line.level === 'error');
const warnLines = () => lines.filter((line) => line.level === 'warn');

describe('ApiExceptionFilter in a running application', () => {
  it('answers malformed JSON with 400 MALFORMED_JSON and no part of the body', async () => {
    const { status, headers, text, body } = await postJson(
      '/probe/echo',
      `{"name": "${SECRET}", oops`,
      { 'x-correlation-id': 'corr-malformed' },
    );
    expect(status).toBe(400);
    expect(body).toEqual({
      code: 'MALFORMED_JSON',
      message: 'the request body is not valid JSON',
      correlationId: 'corr-malformed',
    });
    expect(headers.get('x-correlation-id')).toBe('corr-malformed');
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain('oops');
    expect(errorLines()).toHaveLength(0);
  });

  it('writes the completion line of a request the middleware never saw at the level of its path', async () => {
    expect((await postJson('/metrics?x=1', '{oops')).status).toBe(400);
    expect((await postJson('/probe/echo', '{oops')).status).toBe(400);
    // This logger keeps info and above, so the line of /metrics, at debug, is not here.
    expect(
      lines
        .filter((line) => line.msg === 'request completed')
        .map((line) => [line.level, line.path, line.statusCode]),
    ).toEqual([['info', '/probe/echo', 400]]);
  });

  it('answers a body over 100 KB with 413 PAYLOAD_TOO_LARGE', async () => {
    const raw = JSON.stringify({ name: 'x'.repeat(110 * 1024) });
    const { status, body } = await postJson('/probe/echo', raw);
    expect(status).toBe(413);
    expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    expect(typeof body.correlationId).toBe('string');
  });

  it('accepts a body just under the limit', async () => {
    const { status } = await postJson('/probe/echo', JSON.stringify({ name: 'ok' }));
    expect(status).toBe(201);
  });

  it('answers an unknown route with 404 ROUTE_NOT_FOUND', async () => {
    const { status, text, body } = await call('/no/such/route?token=abc', {
      headers: { 'x-correlation-id': 'corr-404' },
    });
    expect(status).toBe(404);
    expect(body).toEqual({
      code: 'ROUTE_NOT_FOUND',
      message: 'no route matches this method and path',
      correlationId: 'corr-404',
    });
    expect(text).not.toContain('/no/such/route');
  });

  it('answers a validation failure with 400 INVALID_REQUEST and details', async () => {
    const { status, body } = await postJson(
      '/probe/echo',
      JSON.stringify({ name: '   ', extra: SECRET }),
    );
    expect(status).toBe(400);
    expect(body.code).toBe('INVALID_REQUEST');
    expect(body.details).toEqual([
      { field: 'name', message: 'must not be blank' },
      { field: 'extra', message: 'is not an allowed field' },
    ]);
    expect(JSON.stringify(body)).not.toContain(SECRET);
    expect(typeof body.correlationId).toBe('string');
  });

  it('answers InvalidCommandError with 400 INVALID_REQUEST and the domain message', async () => {
    const { status, body } = await call('/probe/invalid-command');
    expect(status).toBe(400);
    expect(body).toMatchObject({
      code: 'INVALID_REQUEST',
      message: 'money must be greater than zero',
    });
  });

  it('answers a path parameter with broken percent-encoding with 400 without echoing it', async () => {
    const { status, text, body } = await call('/probe/param/%FFsecret');
    expect(status).toBe(400);
    expect(body.code).toBe('INVALID_REQUEST');
    expect(text).not.toContain('secret');
  });

  it('answers an unknown error with 500 INTERNAL_ERROR and logs no message', async () => {
    const { status, text, body } = await call('/probe/unknown', {
      headers: { 'x-correlation-id': 'corr-500' },
    });
    expect(status).toBe(500);
    expect(body).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'an unexpected error occurred',
      correlationId: 'corr-500',
    });
    expect(text).not.toContain(SECRET);
    const [line] = errorLines();
    expect(line).toMatchObject({ errorName: 'Error', correlationId: 'corr-500' });
    expect(typeof line?.stack).toBe('string');
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('answers a transient failure with 503, Retry-After and a metric', async () => {
    const { status, headers, body } = await call('/probe/transient');
    expect(status).toBe(503);
    expect(headers.get('retry-after')).toBe('1');
    expect(Object.keys(body).sort()).toEqual(['code', 'correlationId', 'message']);
    expect(body.code).toBe('TEMPORARILY_UNAVAILABLE');
    expect(JSON.stringify(body)).not.toContain('LOCK_TIMEOUT');
    expect(metrics.counters).toEqual([
      { name: 'transient_failures_total', labels: { reason: 'LOCK_TIMEOUT' } },
    ]);
    // Expected under contention: a warning, with the same fields an error line would carry.
    expect(errorLines()).toHaveLength(0);
    const [line, ...others] = warnLines();
    expect(others).toEqual([]);
    expect(line).toMatchObject({
      msg: 'request failed with a server error',
      errorName: 'TransientFailureError',
      code: '55P03',
      reason: 'LOCK_TIMEOUT',
    });
    expect(typeof line?.stack).toBe('string');
  });

  it('logs an unexpected error at error and nothing at warn', async () => {
    const { status } = await call('/probe/unknown');
    expect(status).toBe(500);
    expect(warnLines()).toHaveLength(0);
    expect(errorLines()).toEqual([
      expect.objectContaining({ msg: 'request failed with a server error', errorName: 'Error' }),
    ]);
  });

  it('logs a persistence error with its code and constraint, not its message', async () => {
    const { status, body } = await call('/probe/persistence');
    expect(status).toBe(500);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(warnLines()).toHaveLength(0);
    const [line] = errorLines();
    expect(line).toMatchObject({
      errorName: 'PersistenceError',
      code: '23514',
      constraint: 'wallets_balance_check',
    });
    expect(line?.msg).toBe('request failed with a server error');
    expect(JSON.stringify(line)).not.toContain('database error');
  });

  it('passes the readiness exception through unchanged, unlogged', async () => {
    const { status, headers, body } = await call('/probe/readiness');
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'error', checks: { postgres: 'down' } });
    expect(headers.get('retry-after')).toBeNull();
    expect(headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(errorLines()).toHaveLength(0);
  });

  it('answers any other HttpException with an object body as 500 INTERNAL_ERROR', async () => {
    const { status, text, body } = await call('/probe/object-body', {
      headers: { 'x-correlation-id': 'corr-object-body' },
    });
    expect(status).toBe(500);
    expect(body).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'an unexpected error occurred',
      correlationId: 'corr-object-body',
    });
    expect(text).not.toContain(SECRET);
    expect(errorLines()[0]).toMatchObject({ errorName: 'ServiceUnavailableException' });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('never logs the cause of an error', async () => {
    const { status } = await call('/probe/with-cause');
    expect(status).toBe(500);
    expect(errorLines()).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(CAUSE_SECRET);
    expect(JSON.stringify(lines)).not.toContain('outer failure');
  });

  it('logs only the stack frames of an error with a message of several lines', async () => {
    const { status } = await call('/probe/multiline');
    expect(status).toBe(500);
    const [line] = errorLines();
    expect(typeof line?.stack).toBe('string');
    for (const text of [SECRET, 'first line', 'second line', 'third line', 'leak at']) {
      expect(JSON.stringify(lines)).not.toContain(text);
    }
  });

  it('lets a @Public() route through with an authenticator that refuses everything', async () => {
    const { status, body } = await call('/probe/public');
    expect(status).toBe(200);
    expect(body).toEqual({ ok: true });
  });

  it('answers a guarded route with 401 UNAUTHENTICATED when the authenticator refuses', async () => {
    const { status, body } = await call('/probe/guarded');
    expect(status).toBe(401);
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(typeof body.correlationId).toBe('string');
    expect(errorLines()).toHaveLength(0);
  });

  it('gives a guarded route the principal of the authenticator', async () => {
    const { status, body } = await call('/probe/guarded', {
      headers: { authorization: 'Bearer good' },
    });
    expect(status).toBe(200);
    expect(body).toEqual({ subject: 'client-a', providerId: 'provider-a' });
  });

  it('answers another provider with 403 PROVIDER_ACCESS_DENIED', async () => {
    const auth = { authorization: 'Bearer good' };
    expect(
      (await call('/probe/providers/provider-a', { method: 'POST', headers: auth })).status,
    ).toBe(201);
    const { status, body } = await call('/probe/providers/provider-b', {
      method: 'POST',
      headers: auth,
    });
    expect(status).toBe(403);
    expect(body).toMatchObject({ code: 'PROVIDER_ACCESS_DENIED' });
  });

  const refusals = () => lines.filter((line) => line.msg === 'request refused');
  const correlated = { headers: { 'x-correlation-id': 'corr-refused' } };

  it.each([
    ['a validation failure', () => postJson('/probe/echo', JSON.stringify({ name: SECRET, x: 1 }))],
    ['malformed JSON', () => postJson('/probe/echo', `{"name": "${SECRET}", oops`)],
    ['an unknown route', () => call('/no/such/route?token=abc')],
    ['an unauthenticated call', () => call('/probe/guarded')],
    [
      'another provider',
      () =>
        call('/probe/providers/provider-b', {
          method: 'POST',
          headers: { authorization: 'Bearer good' },
        }),
    ],
    ['a body over the limit', () => postJson('/probe/echo', `"${'x'.repeat(110 * 1024)}"`)],
  ])(
    'logs one refusal line with the status and the code of %s, and nothing else of it',
    async (_label, send) => {
      const { status, body } = await send();

      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      const [line, ...others] = refusals();
      expect(others).toEqual([]);
      expect(line).toEqual({
        level: 'info',
        time: expect.any(String),
        service: 'probe',
        hostname: expect.any(String),
        pid: expect.any(Number),
        correlationId: body.correlationId,
        statusCode: status,
        code: body.code,
        msg: 'request refused',
      });
      expect(JSON.stringify(lines)).not.toContain(SECRET);
      expect(JSON.stringify(lines)).not.toContain('token=abc');
      expect(warnLines()).toHaveLength(0);
      expect(errorLines()).toHaveLength(0);
    },
  );

  it.each([
    ['after the logging middleware', () => call('/probe/invalid-command', correlated)],
    ['before the logging middleware', () => postJson('/probe/echo', '{oops', correlated.headers)],
  ])(
    'writes the refusal line %s before the completion line, under the same correlation id',
    async (_label, send) => {
      await send();

      // The middleware writes its line when the response finishes, which may be after the client
      // has read it.
      const ofRequest = () => lines.filter((line) => line.correlationId === 'corr-refused');
      const deadline = Date.now() + 2_000;
      while (
        !ofRequest().some((line) => line.msg === 'request completed') &&
        Date.now() < deadline
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(ofRequest().map((line) => [line.msg, line.statusCode])).toEqual([
        ['request refused', 400],
        ['request completed', 400],
      ]);
    },
  );

  it('logs a refusal of a polled path at the level of its completion line', async () => {
    expect((await postJson('/metrics?x=1', '{oops')).status).toBe(400);
    // This logger keeps info and above, so the debug line of /metrics is not here.
    expect(refusals()).toEqual([]);
  });

  it('logs no refusal line for a server error', async () => {
    expect((await call('/probe/unknown')).status).toBe(500);
    expect((await call('/probe/transient')).status).toBe(503);
    expect((await call('/probe/readiness')).status).toBe(503);
    expect(refusals()).toEqual([]);
  });
});

describe('toErrorResponse', () => {
  it.each([
    [
      new RequestValidationError([{ field: 'kind', message: 'is required' }]),
      400,
      'INVALID_REQUEST',
    ],
    [new IdempotencyKeyRequiredError(), 400, 'IDEMPOTENCY_KEY_REQUIRED'],
    [new InvalidCursorError(), 400, 'INVALID_CURSOR'],
    [new InvalidCommandError('kind is not a known transaction kind'), 400, 'INVALID_REQUEST'],
    [new UnauthenticatedError(), 401, 'UNAUTHENTICATED'],
    [new TransientFailureError('POOL_EXHAUSTED', 'POOL_TIMEOUT'), 503, 'TEMPORARILY_UNAVAILABLE'],
    [new Error(SECRET), 500, 'INTERNAL_ERROR'],
  ])('maps %p to its status and code', (error, status, code) => {
    const { result } = toErrorResponse(error);
    expect(result.status).toBe(status);
    expect(result.body).toMatchObject({ code });
    expect(JSON.stringify(result.body)).not.toContain(SECRET);
  });

  it('logs only 5xx', () => {
    expect(toErrorResponse(new InvalidCursorError()).log).toBeUndefined();
    expect(toErrorResponse(new Error(SECRET)).log).toBeDefined();
  });

  it.each([
    ['a transient failure', new TransientFailureError('LOCK_TIMEOUT', '55P03'), 'warn'],
    [
      'a transient failure of the pool',
      new TransientFailureError('POOL_EXHAUSTED', 'POOL_TIMEOUT'),
      'warn',
    ],
    ['an unknown error', new Error(SECRET), 'error'],
    ['a persistence error', new PersistenceError({ code: '23514' }), 'error'],
    ['a domain error that escaped', new InsufficientFundsError(SECRET), 'error'],
    ['a framework exception it does not know', new BadRequestException(SECRET), 'error'],
  ] as const)('logs %s at %s', (_label, error, level) => {
    expect(toErrorResponse(error).log?.level).toBe(level);
  });

  it('maps a raw ZodError to 400 INVALID_REQUEST with rebuilt details', () => {
    const result = z.strictObject({ kind: z.enum(['BET']) }).safeParse({ kind: SECRET });
    if (result.success) {
      throw new Error('expected a failure');
    }
    const { result: response } = toErrorResponse(result.error);
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'INVALID_REQUEST',
      details: [{ field: 'kind', message: 'must be one of: BET' }],
    });
    expect(JSON.stringify(response.body)).not.toContain(SECRET);
  });

  it('logs the code of a domain error that escaped a use case', () => {
    const { result, log } = toErrorResponse(new InsufficientFundsError(SECRET));
    expect(result.status).toBe(500);
    expect(log?.fields).toMatchObject({
      errorName: 'InsufficientFundsError',
      code: 'INSUFFICIENT_FUNDS',
    });
    expect(JSON.stringify(log)).not.toContain(SECRET);
  });

  it('names a thrown value that is not an Error by its type', () => {
    expect(toErrorResponse(SECRET).log).toEqual({
      level: 'error',
      fields: { errorName: 'string' },
    });
  });

  it.each([
    [
      'a transient failure',
      new TransientFailureError('LOCK_TIMEOUT', '55P03'),
      { errorName: 'TransientFailureError', code: '55P03', reason: 'LOCK_TIMEOUT' },
    ],
    [
      'a persistence error',
      new PersistenceError({
        code: '23514',
        constraint: 'wallets_balance_check',
        table: 'wallets',
      }),
      { errorName: 'PersistenceError', code: '23514', constraint: 'wallets_balance_check' },
    ],
    [
      'a domain error',
      new InsufficientFundsError(SECRET),
      { errorName: 'InsufficientFundsError', code: 'INSUFFICIENT_FUNDS' },
    ],
    ['an unknown error', new Error(SECRET), { errorName: 'Error' }],
  ])('logs exactly the safe fields of %s, with its stack frames', (_label, error, expected) => {
    const { stack, ...fields } = toErrorResponse(error).log?.fields ?? {};

    expect(fields).toEqual(expected);
    expect(typeof stack).toBe('string');
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it('treats a framework exception it does not know as an unexpected error', () => {
    const { result, log } = toErrorResponse(new BadRequestException(SECRET));
    expect(result.status).toBe(500);
    expect(JSON.stringify({ result, log })).not.toContain(SECRET);
  });

  it('answers a framework 404 as ROUTE_NOT_FOUND without its message', () => {
    const { result } = toErrorResponse(new NotFoundException(`Cannot GET /${SECRET}`));
    expect(result.status).toBe(404);
    expect(result.body).toMatchObject({ code: 'ROUTE_NOT_FOUND' });
    expect(JSON.stringify(result.body)).not.toContain(SECRET);
  });

  it('sends the readiness report as the body of a 503, and logs nothing', () => {
    const report = { status: 'unavailable', checks: { postgres: 'down', sqs: 'up' } };
    const response = toErrorResponse(new ReadinessUnavailableException(report));
    expect(response.result).toEqual({ status: 503, body: report });
    expect(response.log).toBeUndefined();
  });

  it.each([
    ['a 503 with an object body', new ServiceUnavailableException({ status: SECRET })],
    ['a 404 with an object body of its own', new NotFoundException({ found: SECRET })],
    ['a 418 with an object body', new HttpException({ teapot: SECRET }, 418)],
    ['a 400 with an object body', new BadRequestException({ field: SECRET })],
  ])('maps %s that is not the readiness one to 500 INTERNAL_ERROR', (_label, error) => {
    const { result, log } = toErrorResponse(error);
    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(JSON.stringify({ result, log })).not.toContain(SECRET);
  });

  it('keeps only the stack frames, not a message of several lines', () => {
    const error = new Error(`first line\n${SECRET}\n   ${SECRET} again\nleak at 5pm ${SECRET}`);
    const { log } = toErrorResponse(error);
    const stack = String(log?.fields.stack);
    expect(stack).not.toContain(SECRET);
    expect(stack).not.toContain('first line');
    expect(stack).not.toContain('leak at');
    expect(stack).toContain('at ');
    for (const line of stack.split('\n')) {
      expect(line.trimStart().startsWith('at ')).toBe(true);
    }
  });

  it('leaves the stack out when there are no frames', () => {
    const error = new Error(SECRET);
    error.stack = `Error: ${SECRET}\n${SECRET}`;
    const { log } = toErrorResponse(error);
    expect(log).toEqual({ level: 'error', fields: { errorName: 'Error' } });
  });

  it('never logs a cause, of an unknown error or of a framework exception', () => {
    const unknown = new Error('outer', { cause: new Error(CAUSE_SECRET) });
    const framework = new HttpException('boom', 500, { cause: new Error(CAUSE_SECRET) });
    const parser = new BadRequestException('bad', {
      cause: { type: 'entity.parse.failed', body: CAUSE_SECRET },
    });
    for (const error of [unknown, framework, parser]) {
      const response = toErrorResponse(error);
      expect(JSON.stringify(response)).not.toContain(CAUSE_SECRET);
    }
    expect(toErrorResponse(parser).result.body).toMatchObject({ code: 'MALFORMED_JSON' });
  });
});
