import type { Config } from '../config';
import type { KeeperParts, Runner } from './types';

/** What the features give the keeper, one line for each. There is none yet. */
export const RUNNERS: readonly ((config: Config, parts: KeeperParts) => Runner)[] = [];
