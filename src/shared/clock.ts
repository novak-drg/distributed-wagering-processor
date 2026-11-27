/** Source of the current time. The domain receives dates as arguments and never calls this. */
export interface Clock {
  now(): Date;
}

export const CLOCK = Symbol('Clock');
