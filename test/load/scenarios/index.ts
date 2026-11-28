import type { ScenarioName } from '../support/args.ts';
import { distinctWallets } from './distinct-wallets.ts';
import { hotCold } from './hot-cold.ts';
import { hotWallet } from './hot-wallet.ts';
import { mixed } from './mixed.ts';
import { queue } from './queue.ts';
import type { Scenario } from './scenario.ts';

/** The five scenarios by name. */
export const SCENARIOS: Readonly<Record<ScenarioName, Scenario>> = {
  distinct: distinctWallets,
  hot: hotWallet,
  'hot-cold': hotCold,
  mixed,
  queue,
};
