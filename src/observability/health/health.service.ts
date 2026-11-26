import { Inject, Injectable } from '@nestjs/common';
import { type AppLogger, LOGGER } from '../logging/logger.ts';

/** Resolves when the dependency is reachable and rejects otherwise. */
export interface DependencyChecker {
  check(): Promise<void>;
}

export const POSTGRES_CHECKER = Symbol('POSTGRES_CHECKER');
export const SQS_CHECKER = Symbol('SQS_CHECKER');
export const HEALTH_CHECK_TIMEOUT_MS = Symbol('HEALTH_CHECK_TIMEOUT_MS');
export const DEFAULT_HEALTH_CHECK_TIMEOUT_MS = 2000;

type CheckStatus = 'up' | 'down';

export interface ReadinessReport {
  readonly status: 'ok' | 'unavailable';
  readonly checks: { readonly postgres: CheckStatus; readonly sqs: CheckStatus };
}

@Injectable()
export class HealthService {
  constructor(
    @Inject(POSTGRES_CHECKER) private readonly postgres: DependencyChecker,
    @Inject(SQS_CHECKER) private readonly sqs: DependencyChecker,
    @Inject(HEALTH_CHECK_TIMEOUT_MS) private readonly timeoutMs: number,
    @Inject(LOGGER) private readonly logger: AppLogger,
  ) {}

  async readiness(): Promise<ReadinessReport> {
    const [postgres, sqs] = await Promise.all([
      this.run('postgres', this.postgres),
      this.run('sqs', this.sqs),
    ]);
    const ready = postgres === 'up' && sqs === 'up';
    return { status: ready ? 'ok' : 'unavailable', checks: { postgres, sqs } };
  }

  private async run(name: string, checker: DependencyChecker): Promise<CheckStatus> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timed out after ${this.timeoutMs}ms`)),
        this.timeoutMs,
      );
    });
    try {
      await Promise.race([checker.check(), timeout]);
      return 'up';
    } catch (error) {
      this.logger.warn(
        { dependency: name, reason: error instanceof Error ? error.message : 'unknown' },
        'readiness check failed',
      );
      return 'down';
    } finally {
      clearTimeout(timer);
    }
  }
}
