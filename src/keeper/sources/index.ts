import type { Config } from '../../config';
import type { KeeperParts, Source, SourceName } from '../types';
import { schedulesSource } from './schedules';

/** The places quail learns from, one line for each. Whether one is open is for its switch to say (watching.ts). */
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>> = {
  schedules: schedulesSource,
};
