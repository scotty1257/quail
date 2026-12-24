import { z } from 'zod';
import type { Sender as MessageSender } from '../agent/ready';
import type { PromptHook } from '../agent/session';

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
  /** The slash command that wrote `text`: what the queue shows and hands back, so the text is never re-sent as typed. */
  line?: string;
  /** What the transcript and the title show in place of `text`, quail's own prompt (StoredMessage.label). */
  label?: string;
}

/** A queued message as the clients list it. */
export const queueLabel = (input: Input) => input.line ?? input.text;

/**
 * A queued message as it is saved. A field that can't be read is left out and the words are kept, except the sender's
 * mention limits: without them a browser's message could attach any file, so unreadable ones allow no folder.
 */
const savedInputSchema = z.object({
  text: z.string(),
  images: z.array(z.string()).optional().catch(undefined),
  spoken: z.boolean().optional().catch(undefined),
  mentions: z
    .strictObject({ mentionRoots: z.array(z.string()).optional() })
    .optional()
    .catch({ mentionRoots: [] }),
  attached: z.string().optional().catch(undefined),
  ownWords: z.string().optional().catch(undefined),
  unread: z.array(z.string()).optional().catch(undefined),
  line: z.string().optional().catch(undefined),
  label: z.string().optional().catch(undefined),
});

/**
 * The messages waiting in a conversation as its saved row holds them (store.saveQueue), or null when none wait. What
 * the hooks said of a message is not kept: they are asked again when it is sent.
 */
export function queueToSave(queue: readonly Input[]): string | null {
  return queue.length ? JSON.stringify(queue.map(({ hooked: _asked, ...input }) => input)) : null;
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
