import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { NestApplicationOptions } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { ApplicationLogger } from '../shared/application-logger.ts';

/**
 * How long the close of the HTTP server waits for the requests still being handled: as long as the
 * consumer's drain gives a message (10 s), since a request waits for the same wallet locks. A
 * request may wait longer (up to 5 s each for its wallet's admission and a connection, and for the
 * row lock, see below): it is cut off, its transaction may still commit, and a resend with the same
 * key gets the recorded result.
 *
 * The stop adds up these deadlines, one after another: the workers' stop (up to 11 s, the
 * consumer's 10 s drain and 1 s for its releases), this close (up to 10 s), then the last hooks.
 * There the database close waits for the connection of each request cut off here until its
 * statement ends: the 5 s lock_timeout applies to each lock acquisition, and a SELECT ... FOR
 * UPDATE behind other waiters makes two (the tuple's, then the one of the transaction holding it),
 * so a lock wait may reach 10 s; the 15 s statement_timeout, the 20 s query timeout when the
 * database stops answering; the tracing stop takes up to 2 s. With a request cut off while it waits
 * for a lock, about 11 + 10 + 10 + 2 = 33 s, plus up to 1 s to write the logs, within the 45 s
 * stop_grace_period of the containers; a database that stops answering takes the stop past it,
 * and the SIGKILL that follows is recovered from like any crash. Deadlines added up, not measured.
 */
export const HTTP_DRAIN_TIMEOUT_MS = 10_000;

/**
 * Nest's Express adapter with a close that ends while clients keep reusing their connections.
 *
 * Nest closes the HTTP server with server.close(): it stops accepting connections and closes the
 * idle ones, but a connection busy with a request at that moment stays open after the response,
 * and a client that keeps reusing it (a load balancer, a health check every few hundred ms) holds
 * the close, and the process, until the SIGKILL. Measured in Bun 1.4.
 *
 * Here every request still being handled, and every one that arrives on an open connection from
 * then on, is answered with `Connection: close`, so each connection closes after its response.
 * Past `timeoutMs`, the connections still open are closed, a request still being handled included.
 */
export class DrainingExpressAdapter extends ExpressAdapter {
  /** Responses not finished yet. */
  private readonly inProgress = new Set<ServerResponse>();
  private draining = false;

  constructor(
    private readonly applicationLogger: ApplicationLogger,
    private readonly timeoutMs = HTTP_DRAIN_TIMEOUT_MS,
  ) {
    super();
  }

  override initHttpServer(options: NestApplicationOptions): void {
    super.initHttpServer(options);
    // Ahead of Express, which may answer within the same call.
    (this.getHttpServer() as Server).prependListener(
      'request',
      (_request: IncomingMessage, response: ServerResponse) => {
        this.inProgress.add(response);
        response.once('close', () => this.inProgress.delete(response));
        if (this.draining) {
          closeAfterResponse(response);
        }
      },
    );
  }

  /** Resolves once every connection closed, or once the ones left were closed at the deadline. */
  override close(): Promise<unknown> | undefined {
    const server = this.getHttpServer() as Server | undefined;
    if (server === undefined) {
      return super.close();
    }
    this.draining = true;
    this.applicationLogger.info(
      { requestsInProgress: this.inProgress.size },
      'http server closing',
    );
    return new Promise<void>((resolve) => {
      const deadline = setTimeout(() => {
        this.applicationLogger.warn(
          { timeoutMs: this.timeoutMs, requestsInProgress: this.inProgress.size },
          'http server drain timed out',
        );
        server.closeAllConnections();
        resolve();
      }, this.timeoutMs);
      server.close(() => {
        clearTimeout(deadline);
        resolve();
      });
      for (const response of this.inProgress) {
        closeAfterResponse(response);
      }
      server.closeIdleConnections();
    });
  }
}

/**
 * Headers already sent cannot change: that connection ends with its next request, at the runtime's
 * keep-alive timeout, or at the deadline.
 */
function closeAfterResponse(response: ServerResponse): void {
  if (!response.headersSent) {
    response.setHeader('Connection', 'close');
  }
}
