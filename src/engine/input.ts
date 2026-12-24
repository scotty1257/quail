import { z } from 'zod';
import type { Sender as MessageSender } from '../agent/ready';
import type { PromptHook } from '../agent/session';
import type { TurnPins } from '../interaction/turnpins';
import type { Think } from '../llm/backend';
import { isInside } from '../tools/fs';

/**
 * What the sender of a request may attach with @mentions. Without `mentionRoots` the sender is at this machine (the
 * desktop app, the stdio helper) and mentions reach what they reach in the terminal; with it (a browser) a mention
 * that leads outside those folders is refused. Images arrive as data here, so a bare image path is never read.
 */
export type Sender = Pick<MessageSender, 'mentionRoots'>;

/** What the owner sent: the text, and any images (base64) that go with it. */
export interface Input {
  text: string;
  images?: string[];
  /** Said aloud in Talk mode (1.5): the message's <context> asks for an answer to be heard, not read. */
  spoken?: boolean;
  /** The UserPromptSubmit hooks already ran for it (a retry or an edit asks before it cuts): the turn does not ask again. */
  hooked?: PromptHook;
  /**
   * Present when `text` is the owner's own words and its @mentions are still to be attached, under this sender's
   * limits. Absent for what quail writes (a briefing, a custom command, a skill, an MCP prompt): as in the terminal,
   * an `@path` in those attaches nothing.
   */
  mentions?: Sender;
  /** A retry's or an edit's message with its mentions already attached: what the model gets in place of `text`. */
  attached?: string;
  /** For such a message, the owner's own words in it and the paths that aren't theirs (StoredMessage). */
  ownWords?: string;
  unread?: string[];
  /** For such a message, what the owner is told of the files it names that were not attached (PreparedMessage). */
  notAttached?: string;
  /** The slash command that wrote `text`: what the queue shows and hands back, so the text is never re-sent as typed. */
  line?: string;
  /** What the transcript and the title show in place of `text`: a command as typed, a briefing's name (StoredMessage). */
  label?: string;
  /** The model and thinking a custom command names for this turn alone. */
  pins?: TurnPins;
  /**
   * In the queue: its name for the clients (queue.updated), so that what one asks of it never falls to another message
   * with the same words. Random and not saved: a name from before a restart is nobody's.
   */
  id?: string;
  /**
   * In the queue: only the owner starts it (SessionHost.sendQueued), whatever else ends. Stop left it waiting, or it
   * came back with a saved conversation, and may be weeks old. The messages held back at the same moment share the
   * value, and sending one of them lets just those follow it. Not saved: every message that comes back is held.
   */
  heldWith?: symbol;
}

/**
 * A queued message as `sender` may send it on: its mentions reach only what both it and `sender` may attach. The one who
 * queued it may have been the desktop app, or a page of a server that served more folders than it does now.
 */
export function sentBy(input: Input, { mentionRoots: may }: Sender): Input {
  if (!input.mentions || !may) return input;
  const { mentionRoots: might } = input.mentions;
  return { ...input, mentions: { mentionRoots: might ? sharedFolders(might, may) : may } };
}

/** The folders that are in both lists or inside a folder of the other one. */
function sharedFolders(a: string[], b: string[]): string[] {
  const within = (folders: string[], others: string[]) => folders.filter((f) => others.some((o) => isInside(o, f)));
  return [...new Set([...within(a, b), ...within(b, a)])];
}

/** A queued message as the clients list it. */
export const queueLabel = (input: Input) => input.line ?? input.text;

const thinkSchema: z.ZodType<Think> = z.union([z.boolean(), z.enum(['low', 'medium', 'high'])]);

/**
 * A queued message as it is saved. A field that can't be read is left out and the words are kept, with two exceptions
 * that would let a message attach more than it may: unreadable mention limits allow no folder, and when the paths that
 * aren't the owner's can't be read, none of the words count as the owner's.
 */
const savedInputSchema = z
  .object({
    text: z.string(),
    images: z.array(z.string()).optional().catch(undefined),
    spoken: z.boolean().optional().catch(undefined),
    mentions: z
      .strictObject({ mentionRoots: z.array(z.string()).optional() })
      .optional()
      .catch({ mentionRoots: [] }),
    attached: z.string().optional().catch(undefined),
    ownWords: z.string().optional().catch(undefined),
    unread: z.array(z.string()).nullish().catch(null),
    line: z.string().optional().catch(undefined),
    label: z.string().optional().catch(undefined),
    pins: z.object({ model: z.string().optional(), think: thinkSchema.optional() }).optional().catch(undefined),
  })
  .transform(
    ({ unread, ownWords, ...input }): Input => ({
      ...input,
      ...(unread !== null && ownWords !== undefined ? { ownWords } : {}),
      ...(unread ? { unread } : {}),
    }),
  );

/**
 * The messages waiting in a conversation as its saved row holds them (store.saveQueue), or null when none wait. What
 * the hooks said of a message is not kept: they are asked again when it is sent.
 */
export function queueToSave(queue: readonly Input[]): string | null {
  return queue.length
    ? JSON.stringify(queue.map(({ hooked: _asked, id: _id, heldWith: _held, ...input }) => input))
    : null;
}

/** The messages queueToSave wrote, in their order; what is not a message is left out. */
export function savedQueue(saved: string | null): Input[] {
  if (!saved) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(saved);
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  return stored.flatMap((entry) => savedInputSchema.safeParse(entry).data ?? []);
}
