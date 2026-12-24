import { z } from 'zod';
import type { Sender as MessageSender } from '../agent/ready';
import type { PromptHook } from '../agent/session';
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
  /** What the transcript and the title show in place of `text`, quail's own prompt (StoredMessage.label). */
  label?: string;
  /**
   * In the queue: its name, for the clients (queue.updated) and for another engine on the same conversation
   * (sharedQueue), so that what is asked of it or done with it never falls to another message with the same words.
   */
  id?: string;
  /**
   * In the queue: only the owner starts it (SessionHost.sendQueued), whatever else ends. Stop left it waiting, or it
   * came back with a saved conversation, and may be weeks old. The messages held back at the same moment share the
   * value, and sending one of them lets just those follow it. Not saved: every message that comes back is held.
   */
  heldWith?: symbol;
  /**
   * In the queue: a command whose message is still being written (SessionHost.write). It keeps the command's place, and
   * `text` is empty until then. Aborting it ends the writing.
   */
  writing?: AbortController;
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

/**
 * A queued message as it is saved. A field that can't be read is left out and the words are kept, with two exceptions
 * that would let a message attach more than it may: unreadable mention limits allow no folder, and when the paths that
 * aren't the owner's can't be read, none of the words count as the owner's.
 */
const savedInputSchema = z
  .object({
    id: z.string().optional().catch(undefined),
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
  })
  .transform(
    ({ unread, ownWords, ...input }): Input => ({
      ...input,
      ...(unread !== null && ownWords !== undefined ? { ownWords } : {}),
      ...(unread ? { unread } : {}),
    }),
  );

/**
 * The messages waiting in a conversation as its saved row holds them (store.changeQueue), or null when none wait. What
 * the hooks said of a message is not kept: they are asked again when it is sent. A command still being written has no
 * message to keep.
 */
export function queueToSave(queue: readonly Input[]): string | null {
  const written = queue.filter((input) => !input.writing);
  return written.length ? JSON.stringify(written.map(({ hooked: _asked, heldWith: _held, ...input }) => input)) : null;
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

/**
 * The queue `here` brought together with the one in the saved conversation, which another engine may have open too.
 * `known` are the messages (Input.id) both held when they last agreed: one of those that is missing on either side was
 * sent, dropped or taken along there and is gone, and any other is new and joins. The order here stays, so a command
 * still being written, which is in no saved queue, keeps its place; a new one goes after the one it follows there.
 */
export function sharedQueue(here: readonly Input[], saved: readonly Input[], known: ReadonlySet<string>): Input[] {
  const idsOf = (queue: readonly Input[]) => new Set(queue.map((input) => input.id));
  const [mine, theirs] = [idsOf(here), idsOf(saved)];
  const heardOf = ({ id }: Input) => id !== undefined && known.has(id);
  const queue = here.filter((input) => theirs.has(input.id) || !heardOf(input));
  saved.forEach((input, i) => {
    if (mine.has(input.id) || heardOf(input)) return;
    const before = queue.findIndex(({ id }) => id === saved[i - 1]?.id);
    queue.splice(before + 1, 0, input);
  });
  return queue;
}
