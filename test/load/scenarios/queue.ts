import type { Scenario } from './scenario.ts';

// Input through the wager queue, with duplicate deliveries.

export const queue: Scenario = {
  name: 'queue',

  planConcurrency() {
    return undefined;
  },

  async runRepetition() {
    throw new Error('not implemented');
  },
};
