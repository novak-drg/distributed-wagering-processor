import type { ScenarioName } from '../support/args.ts';
import { distinctWallets } from './distinct-wallets.ts';
import { hotWallet } from './hot-wallet.ts';
import { mixed } from './mixed.ts';
import { queue } from './queue.ts';
import type { Scenario } from './scenario.ts';

/** The four scenarios by name. */
export const SCENARIOS: Readonly<Record<ScenarioName, Scenario>> = {
  distinct: distinctWallets,
  hot: hotWallet,
  mixed,
  queue,
};
