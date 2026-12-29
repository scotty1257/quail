import { z } from 'zod';

/**
 * The codes a failed request or a refused hello can carry. Both the helper and the Swift app switch on these names,
 * so they are part of the wire contract: adding one is a protocol change.
 */
export const ERROR_CODES = [
  'busy',
  'notFound',
  'untrusted',
  'invalid',
  'unavailable',
  'cancelled',
  'stale',
  'incompatible',
  'tooLarge',
  /** 1.33: ask again after a passkey check: the page has the owner confirm that it is them. */
  'needsPasskey',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** The error object of a failed reply. `message` is plain English that says what to do next. */
export const errorSchema = z.strictObject({
  code: z.enum(ERROR_CODES),
  message: z.string(),
});
