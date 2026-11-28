import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { safeErrorFieldsWithoutStack } from '../../shared/error-fields.ts';
import { type AppLogger, LOGGER } from '../logging/logger.ts';

/**
 * Resolves when the dependency is reachable and rejects otherwise. The signal aborts when the check
 * timeout expires, so a checker that can cancel its calls does not leave them running.
 */
export interface DependencyChecker {
  check(signal: AbortSignal): Promise<void>;
}

export const POSTGRES_CHECKER = Symbol('POSTGRES_CHECKER');
export const SQS_CHECKER = Symbol('SQS_CHECKER');
export const HEALTH_CHECK_TIMEOUT_MS = Symbol('HEALTH_CHECK_TIMEOUT_MS');
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2000;

type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  readonly status: 'ok' | 'unavailable' | 'shutting_down';
  readonly checks: { readonly postgres: CheckStatus; readonly sqs: CheckStatus };
}

/** The checker did not settle within the timeout. */
class CheckTimeoutError extends Error {
  override readonly name = 'CheckTimeoutError';
}

/**
 * Stable fields of a check failure: the error's name and, when it has one, its code. Never the
 * message: a driver puts connection details there. The stack is left out too: it says nothing
 * about a dependency and would repeat on every probe.
 */
function failureFields(error: unknown): Record<string, unknown> {
  return safeErrorFieldsWithoutStack(error);
}

@Injectable()
export class HealthService implements OnModuleDestroy {
  private shuttingDown = false;

  constructor(
    @Inject(POSTGRES_CHECKER) private readonly postgres: DependencyChecker,
    @Inject(SQS_CHECKER) private readonly sqs: DependencyChecker,
    @Inject(HEALTH_CHECK_TIMEOUT_MS) private readonly timeoutMs: number,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  /**
   * Nest calls this at the start of close(), before the workers drain: from here on readiness
   * fails, so a load balancer stops sending requests while the other routes still answer.
   */
  onModuleDestroy(): void {
    this.shuttingDown = true;
  }

  /** Which dependency is down, never why: the report is the whole 503 body. */
  async readiness(): Promise<ReadinessReport> {
    const [postgres, sqs] = await Promise.all([
      this.run('postgres', this.postgres),
      this.run('sqs', this.sqs),
    ]);
    const checks = { postgres, sqs };
    if (this.shuttingDown) {
      return { status: 'shutting_down', checks };
    }
    const ready = postgres === 'up' && sqs === 'up';
    return { status: ready ? 'ok' : 'unavailable', checks };
  }

  private async run(name: string, checker: DependencyChecker): Promise<CheckStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const error = new CheckTimeoutError(`timed out after ${this.timeoutMs}ms`);
        controller.abort(error);
        reject(error);
      }, this.timeoutMs);
    });
    try {
      await Promise.race([checker.check(controller.signal), timeout]);
      return 'up';
    } catch (error) {
      this.logger.warn({ dependency: name, ...failureFields(error) }, 'readiness check failed');
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  }
}
