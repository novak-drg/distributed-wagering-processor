// `pg` ships no types: the part of its Client that the database code uses (pg 8.23).
declare module 'pg' {
  export class Client {
    constructor(config?: object);
    query(...args: unknown[]): unknown;
    end(): Promise<void>;
  }
}
