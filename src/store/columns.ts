import { z } from 'zod';
import { type Label, parseLabel, type Writer } from '../autonomy/label';
import type { SourceName } from '../keeper/types';

/**
 * How the columns of quail's own tables are read, for the zod shape of a row. A damaged column makes the row
 * unreadable, which its reader gives as undefined, unless the shape says what stands in for it.
 */

/** A column of JSON. What isn't JSON, or not of this shape, can't be read. */
export const jsonOf = <T extends z.ZodType>(shape: T) =>
  z
    .string()
    .transform((text, ctx): unknown => {
      try {
        return JSON.parse(text);
      } catch {
        ctx.addIssue('not JSON');
        return z.NEVER;
      }
    })
    .pipe(shape);

/** A column that may be NULL, which is undefined in quail's own types. */
export const maybe = <T extends z.ZodType>(shape: T) => shape.nullable().transform((value) => value ?? undefined);

/** A label that can't be read is UNLABELLED, so it doesn't make the row unreadable: it makes it one that asks. */
export const LABEL = z.unknown().transform((text): Label => parseLabel(typeof text === 'string' ? text : undefined));

/** Read by the rule for the writers of a label. */
export const WRITER = z.custom<Writer>(
  (value) =>
    typeof value === 'string' &&
    parseLabel(JSON.stringify({ writers: [value], holds: {} })).writers.includes(value as Writer),
);

/** All of them have to be here for this to compile, so a new source can't be forgotten. */
const SOURCES: Record<SourceName, true> = {
  calendar: true,
  reminders: true,
  mail: true,
  messages: true,
  contacts: true,
  apps: true,
  screen: true,
  weather: true,
  pages: true,
  schedules: true,
  quail: true,
};
export const SOURCE_NAME = z.enum(Object.keys(SOURCES) as [SourceName, ...SourceName[]]);
