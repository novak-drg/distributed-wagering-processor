import { Body, Controller, Get, Inject, Param, Post, Req, Res } from '@nestjs/common';
import { principalOf } from '../../http/auth/auth.guard.ts';
import {
  assertIdempotencyKeyNamespace,
  assertProviderAccess,
  canAccessProvider,
} from '../../http/auth/provider-access.ts';
import type { HttpResult } from '../../http/http-result.ts';
import { getCorrelationId } from '../../observability/logging/request-context.ts';
import {
  APPLY_WAGER_TRANSACTION,
  type ApplyWagerTransaction,
} from '../application/apply-wager-transaction.contract.ts';
import {
  WAGER_TRANSACTION_QUERIES,
  type WagerTransactionQueries,
} from '../application/wager-transaction-queries.contract.ts';
import { presentApplyOutcome, presentTransaction } from './wager-transaction.presenter.ts';
import {
  IDEMPOTENCY_KEY_HEADER,
  isValidProviderPathParam,
  parseIdempotencyKey,
  parseSubmitWagerTransactionBody,
} from './wager-transaction.schemas.ts';

/** The part of the framework request a controller reads. */
interface HttpRequest {
  /** Every value of each header, a repeated header included (Node's IncomingMessage). */
  readonly headersDistinct: Readonly<Record<string, string[] | undefined>>;
}

/** The part of the framework response a controller writes: status and headers. */
interface HttpResponse {
  status(code: number): unknown;
  setHeader(name: string, value: string): unknown;
}

/** Applies the status and headers of `result` and returns its body for the framework to send. */
function reply(response: HttpResponse, result: HttpResult): unknown {
  response.status(result.status);
  for (const [name, value] of Object.entries(result.headers ?? {})) {
    response.setHeader(name, value);
  }
  return result.body;
}

/** The request's correlation id, set by the logging middleware on every route. */
function requestCorrelationId(): string {
  const correlationId = getCorrelationId();
  if (correlationId === undefined) {
    throw new Error('no correlation id: the request did not pass the logging middleware');
  }
  return correlationId;
}

/**
 * Submission and lookup of wager transactions. A caller bound to a provider may only submit (with
 * keys of its own namespace) and look up that provider's transactions.
 */
@Controller()
export class WagerTransactionsController {
  constructor(
    @Inject(APPLY_WAGER_TRANSACTION) private readonly applyTransaction: ApplyWagerTransaction,
    @Inject(WAGER_TRANSACTION_QUERIES) private readonly queries: WagerTransactionQueries,
  ) {}

  /** Checked in order: header, body, the caller's provider, then the caller's key namespace. */
  @Post('wagering/transactions')
  async submit(
    @Body() body: unknown,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    const idempotencyKey = parseIdempotencyKey(
      request.headersDistinct[IDEMPOTENCY_KEY_HEADER.toLowerCase()],
    );
    const fields = parseSubmitWagerTransactionBody(body);
    const principal = principalOf(request);
    assertProviderAccess(principal, fields.providerId);
    assertIdempotencyKeyNamespace(principal, idempotencyKey);
    const outcome = await this.applyTransaction.execute(
      { idempotencyKey, ...fields },
      { correlationId: requestCorrelationId() },
    );
    return reply(response, presentApplyOutcome(outcome));
  }

  /**
   * A :transactionId that is not a canonical UUID reads as an unknown transaction (404). So does a
   * transaction of another provider than the caller's: a 403 would tell that the id exists.
   */
  @Get('wagering/transactions/:transactionId')
  async byId(
    @Param('transactionId') transactionId: string,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    const transaction = await this.queries.byId(transactionId);
    const visible =
      transaction !== undefined && canAccessProvider(principalOf(request), transaction.providerId)
        ? transaction
        : undefined;
    return reply(response, presentTransaction(visible));
  }

  /** The caller's provider is checked before the path, so a foreign provider never learns more. */
  @Get('providers/:providerId/wagering/transactions/:externalTransactionId')
  async byProviderAndExternalId(
    @Param('providerId') providerId: string,
    @Param('externalTransactionId') externalTransactionId: string,
    @Req() request: HttpRequest,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    assertProviderAccess(principalOf(request), providerId);
    if (!isValidProviderPathParam(providerId) || !isValidProviderPathParam(externalTransactionId)) {
      return reply(response, presentTransaction(undefined));
    }
    const transaction = await this.queries.byProviderAndExternalId(
      providerId,
      externalTransactionId,
    );
    return reply(response, presentTransaction(transaction));
  }
}
