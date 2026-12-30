import { z } from 'zod';

/**
 * What the inbox keeps of a mail beside its subject and its text, as JSON in the column `data`. Everybody who reads such
 * a row reads it with these, so nobody guesses a field. Addresses are in lower case, and a Message-ID has no angle
 * brackets anywhere.
 */

/** Left out when it isn't so, so `IS NULL` and `IS NOT 1` both work in SQL. */
const flag = z.literal(true).optional();

/** A mail that came: `mail.new`, or `mail.old` for one that was there before quail first looked. */
export const mailIn = z.strictObject({
  uid: z.int(),
  validity: z.int(),
  /** The address on it, proven or not. Empty when there is none that is one. */
  from: z.string(),
  name: z.string().optional(),
  to: z.array(z.string()),
  cc: z.array(z.string()),
  /** Empty when it has none, and then it can't be answered in its thread. */
  messageId: z.string(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()),
  files: z.array(z.strictObject({ name: z.string(), type: z.string(), bytes: z.int() })),
  proven: z.boolean(),
  /** It says more than quail keeps. */
  cut: flag,
  /** It was read before quail first saw it. */
  read: flag,
  auto: flag,
  bulk: flag,
  list: flag,
  /** This mail says that another one came back: that one's Message-ID, without the angle brackets. */
  bounced: z.string().optional(),
  /** Whom the report says the mail didn't reach, as it names them. Anyone can write one: compare with whom it went to. */
  bouncedTo: z.array(z.string()).optional(),
  /** What sorting found. It is written into the row afterwards, and never by the source. */
  sorted: z.enum(['drop', 'digest', 'now']).optional(),
});
export type MailIn = z.infer<typeof mailIn>;

/** A mail the owner sent: `mail.sent`. */
export const mailOut = z.strictObject({
  to: z.array(z.string()),
  cc: z.array(z.string()),
  /** What the owner calls themselves in From. */
  name: z.string().optional(),
  messageId: z.string(),
  inReplyTo: z.string().optional(),
  references: z.array(z.string()),
  /** It went out before quail first looked: it is no news, and `correspondents` has it already. */
  old: flag,
});
export type MailOut = z.infer<typeof mailOut>;
