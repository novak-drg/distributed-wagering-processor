import type { Scenario } from './scenario.ts';

// Replays, key conflicts, rejections and contested refunds on a few wallets.

export const mixed: Scenario = {
  name: 'mixed',

  planConcurrency(instances) {
    return instances === 1 ? [32] : [64];
  },

  async runRepetition() {
    throw new Error('not implemented');
  },
};
