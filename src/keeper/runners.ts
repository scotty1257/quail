import type { Config } from '../config';
import { initiativeRunner } from '../initiative/initiative';
import { nudgesRunner } from '../initiative/nudges';
import type { KeeperParts, Runner } from './types';

/** What the features give the keeper, one line for each. */
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[] = [
  (config, parts) =>
    nudgesRunner(config, {
      ...{ now: () => parts.now(), presence: () => parts.presence() },
      show: (n, way, row) => parts.show(n, way, row),
    }),
  (config, parts) => initiativeRunner(config, { now: () => parts.now(), presence: () => parts.presence() }),
];
