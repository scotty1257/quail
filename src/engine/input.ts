import { z } from 'zod';
import type { Sender as MessageSender } from '../agent/ready';
import type { PromptHook } from '../agent/session';
import type { TurnPins } from '../interaction/turnpins';
import type { Think } from '../llm/backend';
import type { Waited } from '../store/db';
import { isInside } from '../tools/fs';
import type { Reads } from '../tools/sensitive';
import { sha256 } from '../util/hash';

/**
 * What the sender of a request may attach with @mentions. Without `mentionRoots` the sender is at this machine (the
 * desktop app, the stdio helper) and mentions reach what they reach in the terminal; with it (a browser) a mention
 * that leads outside those folders is refused. Images arrive as data here, so a bare image path is never read.
 */
export type Sender = Pick<MessageSender, 'mentionRoots'>;

/** What the input of a client's message or command says of where it was sent from. */
export const sentAtThisMac = ({ mentionRoots }: Sender): Pick<Input, 'atThisMac'> =>
  mentionRoots === undefined ? { atThisMac: true } : {};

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
  /**
   * Everyone who had a hand in sending it sits at this Mac (sentAtThisMac), so that its turn may read the money records
   * (TurnOptions.atThisMac). Absent for a browser, and for a message whose sender isn't known.
   */
  atThisMac?: true;
  /** A retry's or an edit's message with its mentions already attached: what the model gets in place of `text`. */
  attached?: string;
  /** For such a message, the owner's own words in it and the paths that aren't theirs (StoredMessage). */
  ownWords?: string;
  unread?: string[];
  /** For such a message, what the owner typed for text they didn't write all of (StoredMessage.typedLine). */
  typedLine?: string;
  /** For such a message, what the owner is told of the files it names that were not attached (PreparedMessage). */
  notAttached?: string;
  /** For such a message, how many of its images are gone (StoredMessage): the page and the model are told again. */
  imagesGone?: number;
  /** The slash command that wrote `text`: what the queue shows and hands back, so the text is never re-sent as typed. */
  line?: string;
  /** Shown for `text`, a prompt of quail's own, in the transcript and the title: a briefing's name (StoredMessage). */
  label?: string;
  /** The model and thinking a custom command names for this turn alone. */
  pins?: TurnPins;
  /**
   * What a custom command's shell part (Expansion.read) or an MCP prompt read that the egress guard counts, once
   * `text` is said.
   */
  read?: string | Reads;
  /**
   * In the queue: its name, for the clients (queue.updated) and for another engine on the same conversation
   * (sharedQueue), so that what is asked of it or done with it never falls to another message with the same words.
   */
  id?: string;
  /**
   * The id its page gave the request it came with, so that a page which lost the reply learns that it waits, also from
   * an engine started since (SessionHost.waitsFor). It names the message for nobody else: a page may use an id again.
   */
  asked?: string;
  /**
   * In the queue: only the owner starts it (SessionHost.sendQueued), whatever else ends. Stop left it waiting, or it
   * came back with a saved conversation, and may be weeks old. The messages held back at the same moment share the
   * value, and sending one of them lets just those follow it. Not saved: every message that comes back is held.
   */
  heldWith?: symbol;
  /**
   * In the queue: read from the saved conversation and not sent here, so another engine that has it open may be about
   * to send it. Not saved.
   */
  kept?: boolean;
  /**
   * In the queue: a command whose message is still being written (SessionHost.write). It keeps the command's place, and
   * `text` is empty until then. Aborting it ends the writing. Not saved: one whose engine stopped comes back unwritten.
   */
  writing?: AbortController;
  /**
   * In a turn: where it waited, and is noted as being sent until the conversation holds it (store.noteSending). Not
   * saved.
   */
  waited?: Waited;
  /** In a turn: the turn before it ended for this message (TurnOptions.steering). Not saved. */
  steers?: boolean;
}

/** Whether it is a command with no message yet: one being written, or one whose engine stopped before it was. */
export const isUnwritten = (input: Input): input is Input & { line: string } =>
  input.line !== undefined && input.text === '';

/**
 * A queued message as `sender` may send it on: its mentions reach only what both it and `sender` may attach. The one who
 * queued it may have been the desktop app, or a page of a server that served more folders than it does now. Sent on by a
 * browser it is no message from this Mac any more, since its answer goes there.
 */
export function sentBy(input: Input, { mentionRoots: may }: Sender): Input {
  if (!may) return input;
  const { atThisMac: _, ...sent } = input;
  if (!sent.mentions) return sent;
  const { mentionRoots: might } = sent.mentions;
  return { ...sent, mentions: { mentionRoots: might ? sharedFolders(might, may) : may } };
}

/** The folders that are in both lists or inside a folder of the other one. */
function sharedFolders(a: string[], b: string[]): string[] {
  const within = (folders: string[], others: string[]) => folders.filter((f) => others.some((o) => isInside(o, f)));
  return [...new Set([...within(a, b), ...within(b, a)])];
}

/** A queued message as the clients list it. */
export const queueLabel = (input: Input) => input.line ?? input.text;

const thinkSchema: z.ZodType<Think> = z.union([z.boolean(), z.enum(['low', 'medium', 'high'])]);

/** What a command read, as it is saved: a plain phrase is a secret. Anything else can't be read. */
const readSchema = z.union([
  z.string(),
  z.strictObject({ secret: z.string() }),
  z.strictObject({ outside: z.string() }),
]);

/**
 * A queued message as it is saved. A field that can't be read is left out and the words are kept, with three exceptions
 * that would let a message attach more than it may, or pass for the owner's: unreadable mention limits allow no folder,
 * when the paths that aren't the owner's can't be read, none of the words count as the owner's, and an unreadable typed
 * line says that nothing was typed.
 */
const savedInputSchema = z
  .object({
    id: z.string().optional().catch(undefined),
    asked: z.string().optional().catch(undefined),
    text: z.string(),
    images: z.array(z.string()).optional().catch(undefined),
    spoken: z.boolean().optional().catch(undefined),
    mentions: z
      .strictObject({ mentionRoots: z.array(z.string()).optional() })
      .optional()
      .catch({ mentionRoots: [] }),
    atThisMac: z.literal(true).optional().catch(undefined),
    attached: z.string().optional().catch(undefined),
    ownWords: z.string().optional().catch(undefined),
    typedLine: z.string().optional().catch(''),
    unread: z.array(z.string()).nullish().catch(null),
    line: z.string().optional().catch(undefined),
    label: z.string().optional().catch(undefined),
    pins: z.object({ model: z.string().optional(), think: thinkSchema.optional() }).optional().catch(undefined),
    // One that can't be read says that there was something.
    read: readSchema.optional().catch('ran a command that read a secret'),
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
 * the hooks said of a message is not kept: they are asked again when it is sent. A command still being written is kept
 * as its line and pictures, and is written when the owner sends it (isUnwritten).
 */
export function queueToSave(queue: readonly Input[]): string | null {
  return queue.length ? `[${queue.map(inputToSave).join(',')}]` : null;
}

/** One message as queueToSave has it. */
export function inputToSave(input: Input): string {
  const { hooked: _asked, heldWith: _held, kept: _kept, writing: _writing, ...rest } = input;
  const { waited: _waited, steers: _steers, ...saved } = rest;
  return JSON.stringify(saved);
}

/**
 * The messages queueToSave wrote, in their order; what is not a message is left out. One saved before they had names is
 * named after its place and its words: it has the same name each time it is read, until the queue is saved again.
 */
export function savedQueue(saved: string | null): Input[] {
  if (!saved) return [];
  let stored: unknown;
  try {
    stored = JSON.parse(saved);
  } catch {
    return [];
  }
  if (!Array.isArray(stored)) return [];
  const read = stored.flatMap((entry) => savedInputSchema.safeParse(entry).data ?? []);
  return read.map((input, place) => ({ ...input, id: input.id ?? sha256(`${place} ${input.text}`) }));
}

/**
 * The messages of `queue` that wait still, where `other` is the same queue as another engine has it, and `known` as in
 * sharedQueue: one that both knew and only `queue` still has was sent or dropped there.
 */
export function stillWaiting(queue: readonly Input[], other: readonly Input[], known: ReadonlySet<string>): Input[] {
  const there = new Set(other.map(({ id }) => id));
  return queue.filter(({ id }) => id === undefined || !known.has(id) || there.has(id));
}

/**
 * The queue `here` brought together with the one in the saved conversation, which another engine may have open too.
 * `known` are the messages (Input.id) both held when they last agreed: one of those that is missing on either side was
 * sent, dropped or taken along there and is gone, and any other is new and joins. The order here stays; a new one goes
 * after the one it follows there.
 */
export function sharedQueue(here: readonly Input[], saved: readonly Input[], known: ReadonlySet<string>): Input[] {
  const mine = new Set(here.map(({ id }) => id));
  const queue = stillWaiting(here, saved, known).map((input) => asWritten(input, saved));
  saved.forEach((input, i) => {
    if (mine.has(input.id) || (input.id !== undefined && known.has(input.id))) return;
    const before = queue.findIndex(({ id }) => id === saved[i - 1]?.id);
    queue.splice(before + 1, 0, input);
  });
  return queue;
}

/** A command that waits here unwritten, with its message and what goes with that once another engine has written it: that is not done twice. */
function asWritten(input: Input, saved: readonly Input[]): Input {
  if (!isUnwritten(input) || input.writing) return input;
  const { text, pins, read } = saved.find(({ id }) => id === input.id) ?? {};
  return text ? { ...input, text, ...(pins ? { pins } : {}), ...(read ? { read } : {}) } : input;
}
