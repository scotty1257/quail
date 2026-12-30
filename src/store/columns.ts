import { z } from 'zod';
import type { Json } from '../autonomy/digest';
import { type Label, labelInChat, parseLabel, type Writer } from '../autonomy/label';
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

/** A column that holds one of these names. All of the type have to be given, so a new one can't be forgotten here. */
export const oneOf = <T extends string>(names: Record<T, true>) => z.enum(Object.keys(names) as [T, ...T[]]);

/** Whatever JSON.parse gave, untouched: the digest of an effect is worked out from it again. */
export const ANY_JSON = z.custom<Json>((value) => value !== undefined);

/** A label that can't be read is UNLABELLED, so it doesn't make the row unreadable: it makes it one that asks. */
export const LABEL = z.unknown().transform((text): Label => parseLabel(typeof text === 'string' ? text : undefined));

/** The label of what a chat may be told of. One that can't be read holds every kind there (labelInChat). */
export const LABEL_IN_CHAT = z.unknown().transform((text): Label => labelInChat(String(text)));

/** Read by the rule for the writers of a label. */
export const WRITER = z.custom<Writer>(
  (value) =>
    typeof value === 'string' &&
    parseLabel(JSON.stringify({ writers: [value], holds: {} })).writers.includes(value as Writer),
);

export const SOURCE_NAME = oneOf<SourceName>({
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
});
