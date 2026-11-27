import type { Scenario } from './scenario.ts';

// Lock contention: every client on one wallet.

export const hotWallet: Scenario = {
  name: 'hot',

  planConcurrency(instances) {
    return instances === 1 ? [32] : [64];
  },

  async runRepetition() {
    throw new Error('not implemented');
  },
};
