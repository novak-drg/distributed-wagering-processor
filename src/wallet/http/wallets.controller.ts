import { Body, Controller, Get, Inject, Param, Post, Query, Res } from '@nestjs/common';
import type { HttpResult } from '../../http/http-result.ts';
import { getCorrelationId } from '../../observability/logging/request-context.ts';
import {
  OPEN_WALLET,
  type OpenWallet,
  RECONCILE_WALLET,
  type ReconcileWallet,
  WALLET_QUERIES,
  type WalletQueries,
} from '../application/wallet.contract.ts';
import {
  presentLedgerPage,
  presentOpenOutcome,
  presentReconciliation,
  presentWallet,
} from './wallet.presenter.ts';
import { isWalletIdPathParam, parseLedgerQuery, parseOpenWalletBody } from './wallet.schemas.ts';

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
 * Wallet endpoints. Path ids are any text: an id that is not a canonical UUID reads as an unknown
 * wallet (404), never as a validation error.
 */
@Controller('wallets')
export class WalletsController {
  constructor(
    @Inject(OPEN_WALLET) private readonly openWallet: OpenWallet,
    @Inject(WALLET_QUERIES) private readonly queries: WalletQueries,
    @Inject(RECONCILE_WALLET) private readonly reconcileWallet: ReconcileWallet,
  ) {}

  @Post()
  async open(
    @Body() body: unknown,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    const command = parseOpenWalletBody(body);
    const outcome = await this.openWallet.execute(command, {
      correlationId: requestCorrelationId(),
    });
    return reply(response, presentOpenOutcome(outcome));
  }

  @Get(':walletId')
  async byId(
    @Param('walletId') walletId: string,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    return reply(response, presentWallet(await this.queries.byId(walletId)));
  }

  /** The path before the query: an id no wallet can have is 404 whatever the query holds. */
  @Get(':walletId/ledger')
  async ledger(
    @Param('walletId') walletId: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    if (!isWalletIdPathParam(walletId)) {
      return reply(response, presentLedgerPage({ type: 'WALLET_NOT_FOUND' }));
    }
    const page = parseLedgerQuery(query, walletId);
    return reply(response, presentLedgerPage(await this.queries.ledger(walletId, page)));
  }

  @Post(':walletId/reconciliation')
  async reconcile(
    @Param('walletId') walletId: string,
    @Res({ passthrough: true }) response: HttpResponse,
  ): Promise<unknown> {
    return reply(response, presentReconciliation(await this.reconcileWallet.execute(walletId)));
  }
}
