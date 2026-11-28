import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { NestApplicationOptions } from '@nestjs/common';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { ApplicationLogger } from '../shared/application-logger.ts';

/**
 * How long the close of the HTTP server waits for the requests still being handled: as long as the
 * consumer's drain gives a message (10 s), since a request waits for the same wallet locks. With
 * the workers' stop before it (up to about 10 s) and the last hooks after it (a few seconds), the
 * stop stays within the 30 s stop_grace_period of the containers.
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
