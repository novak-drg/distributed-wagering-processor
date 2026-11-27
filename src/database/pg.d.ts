// `pg` ships no types: the part of it that the code uses (pg 8.23, pg-pool 3.14).
declare module 'pg' {
  export class Client {
    constructor(config?: object);
    query(...args: unknown[]): unknown;
    end(): Promise<void>;
  }

  export interface QueryResult<R> {
    readonly rows: R[];
  }

  /** A connection checked out of a Pool. */
  export interface PoolClient {
    query<R = Record<string, unknown>>(text: string): Promise<QueryResult<R>>;
    /** Back to the pool; with a truthy argument the connection is closed and dropped instead. */
    release(destroy?: boolean): void;
  }

  export class Pool {
    constructor(config?: object);
    /** The configuration it was built with. */
    readonly options: Readonly<Record<string, unknown>>;
    connect(): Promise<PoolClient>;
    /** Closes the idle connections, then the others as they are released. */
    end(): Promise<void>;
    /** An idle connection that failed; the pool has already dropped it. */
    on(event: 'error', listener: (error: Error) => void): this;
  }
}
