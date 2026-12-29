import type { Config } from '../../config';
import type { KeeperParts, Source, SourceName } from '../types';
import { calendarSource } from './calendar';
import { remindersSource } from './reminders';
import { schedulesSource } from './schedules';
import { weatherSource } from './weather';

/** The places quail learns from, one line for each. Whether one is open is for its switch to say (watching.ts). */
export const SOURCES: Readonly<Partial<Record<SourceName, (config: Config, parts: KeeperParts) => Source>>> = {
  calendar: calendarSource,
  reminders: remindersSource,
  weather: weatherSource,
  schedules: schedulesSource,
};
