/** Unit of atomic work over the database. Nested runs are not supported. */
export interface TransactionRunner {
  /** Runs `work` in one SQL transaction: commits when it resolves, rolls back when it rejects. */
  run<T>(work: () => Promise<T>): Promise<T>;
}

export const TRANSACTION_RUNNER = Symbol('TransactionRunner');
