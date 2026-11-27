import type { ApiClient } from '../../integration/api/support.ts';
import type { TestDatabase } from '../../integration/support/database.ts';
import type { TestQueues } from '../../integration/support/queues.ts';
import type { LoadOptions, ScenarioName } from '../support/args.ts';
import type { LoadInstance } from '../support/instances.ts';
import type { RepetitionReport } from '../support/report.ts';

export interface ScenarioContext {
  readonly runId: string;
  readonly providerId: string;
  readonly db: TestDatabase;
  readonly queues: TestQueues;
  readonly instances: readonly LoadInstance[];
  /** One client per instance, in instance order. */
  readonly apis: readonly ApiClient[];
  readonly options: LoadOptions;
}

export interface Scenario {
  readonly name: ScenarioName;
  /** Clients of an HTTP block with this many instances; undefined for the queue scenario. */
  planConcurrency(instances: number): readonly number[] | undefined;
  /**
   * One repetition: opens its wallets, drives the load, waits for quiet and runs its checks.
   * Throws only when the repetition could not run at all.
   */
  runRepetition(
    context: ScenarioContext,
    concurrency: number | undefined,
    repetition: number,
  ): Promise<RepetitionReport>;
}
