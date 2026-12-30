import { useRef, useState, useSyncExternalStore } from 'react';
import { nameInOneLine } from '../../src/util/text';
import { type Attachment, attachmentFrom, imagesLength, isPicture, messageRoom, type Picture } from './attachment';
import {
  type CommandEntry,
  completeMention,
  mentionAt,
  queuedRecall,
  recalledFrom,
  runsOwnCommand,
  sendLine,
  takesNoImages,
} from './composer';
import { type Connection, mayHaveArrived, untilAnswered } from './connection';
import { type Draft, filledImages, filledText, subscribeDraft, takeDraft } from './draft';
import { type Mentions, withMentions } from './filemention';
import { type Fitted, fitTogether, type Refused, refusalLine, type Shrink } from './fitpictures';
import { shrinkPicture } from './picturecanvas';
import { DOUBLE_PRESS_MS } from './questionfocus';
import { quotedAfter } from './quote';
import { recalledSent, rememberSent, type SentHandle } from './sent';
import { type BrowseStep, type Browsing, browse } from './senthistory';
import { commandMenu, type MenuRow, type MenuSection } from './slashmenu';
import {
  droppedLine,
  type Late,
  mergeLate,
  nextSend,
  returnedIn,
  type Unsent,
  type UnsentStore,
  unsentStore,
  withoutImage,
} from './unsent';
import { sayArg } from './voice/say';

/*
 * The composer's state and everything that changes it, as a plain object the page draws from: what is in the box,
 * what is attached, the menu, and the sends. It holds no DOM: the view (views/Composer.tsx) tells it what was typed
 * and where the focus went, and keeps the caret, the menu's placement and the image viewer to itself. Being plain, it
 * is tested with a fake connection and no React.
 */

/**
 * A command.list reply as the page reads it. `own` (protocol 1.16) is the user's skills, custom commands and MCP
 * prompts, read entry by entry so one odd entry drops alone instead of emptying the menu.
 */
type CommandListReply = { commands: CommandEntry[]; own?: unknown };

/**
 * One of `own`'s entries, read defensively: anything but a `/name` of a known source is dropped; no help is ''; one that
 * doesn't say whether it needs words is taken to, so that Enter completes it and doesn't run it.
 */
function ownEntry(o: unknown): CommandEntry | undefined {
  if (!o || typeof o !== 'object') return undefined;
  const { name, help, source, needsWords } = o as Record<string, unknown>;
  if (typeof name !== 'string' || !name.startsWith('/')) return undefined;
  if (source !== 'skill' && source !== 'command' && source !== 'mcp') return undefined;
  return { name, aliases: [], help: typeof help === 'string' ? help : '', source, needsWords: needsWords !== false };
}

/** The built-ins, then the user's own that no built-in name takes (the engine already leaves those out). */
function mergedCommands(r: CommandListReply): CommandEntry[] {
  const own = Array.isArray(r.own) ? r.own.map(ownEntry).filter((c) => c !== undefined) : [];
  const taken = new Set(r.commands.flatMap((c) => [c.name, ...c.aliases]));
  return [...r.commands, ...own.filter((c) => !taken.has(c.name))];
}

/**
 * Asks the engine for the commands `sessionId`'s menu offers: that conversation's skills (a trusted project's
 * included), or on home the user's alone. When the engine refuses the conversation (notFound: one this page no
 * longer follows), the list without one, so the built-ins always show. Rejects only when that fails too. A dropped
 * connection is no refusal: the same list is asked for again, or the menu would lack the conversation's own skills.
 */
export async function askForCommands(
  connection: Pick<Connection, 'request'>,
  sessionId?: string,
): Promise<CommandEntry[]> {
  const ask = (params: { sessionId?: string }) => untilAnswered(() => connection.request('command.list', params));
  const reply = sessionId ? await ask({ sessionId }).catch(() => ask({})) : await ask({});
  return mergedCommands(reply);
}

/**
 * Raised by forgetCommands: a composer's list from before it is asked for again, as after a reload. Each test starts
 * this way.
 */
let generation = 0;

/** Lets go of every composer's command list, so the next look asks the engine afresh. */
export function forgetCommands(): void {
  generation += 1;
}

/** An image file as the base64 the model takes (no data: prefix). */
function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

/** Takes a line in place of the conversation's request: home opens a conversation with it, Edit replaces a message. */
export type SendTo = (text: string, images: string[]) => Promise<void>;

/** What a composer is built with, for its whole life. Everything after `onError` has a default. */
export interface ComposerDeps {
  connection: Pick<Connection, 'request'>;
  /** Says why a send failed; the text is already back in the box. */
  onError: (message: string) => void;
  /**
   * Why nothing can be sent to the conversation now, or undefined when it can. A `message` stays in the box, which the
   * reason may say; a `command` run from the action search was never in it.
   */
  refusal?: (what: 'message' | 'command') => string | undefined;
  /** A send is leaving. What it returns is called once the engine has taken it: a page clears its old error then. */
  onSending?: () => () => void;
  /** Carries out /say with this argument and returns what to say of it (voice/say.ts); without it the line is sent. */
  say?: (arg: string) => string | undefined;
  /** Hears what is in the box as it changes: home carries what is left there into a conversation it opens. */
  onDraftChange?: (text: string, images: string[]) => void;
  /** Where what is unsent is kept for the next composer here (unsent.ts); a composer without one keeps nothing. */
  unsent?: UnsentStore;
  /** An image file as bare base64; FileReader by default. */
  readFile?: (file: File) => Promise<string>;
  /** Makes a picture that does not fit the message smaller; on a canvas by default. */
  shrink?: Shrink;
  /** Runs a draft's send later; one microtask by default (see connect). */
  defer?: (fn: () => void) => void;
  /** Where drafts wait for a composer; draft.ts by default. */
  drafts?: { take: (sessionId?: string) => Draft | undefined; subscribe: (fn: () => void) => () => void };
  /** Where a message's images wait to show under it; sent.ts by default. */
  sent?: {
    remember: (sessionId: string, text: string, images: string[]) => SentHandle;
    recalled: (sessionId: string, text: string, images: string[]) => void;
  };
}

/** What the page says about where the composer is, on every draw. */
export interface ComposerContext {
  /** The conversation it writes to; none on the home page. */
  sessionId?: string;
  /** Home is opening a conversation: nothing changes until it opens. */
  held: boolean;
  /** The messages queued, as the engine last said. */
  queue: readonly string[];
  /** Their ids, in the same order, when the engine gives them. */
  queueIds?: readonly string[];
  /**
   * The messages the owner sent here, newest first (sentMessages), which Up goes back through; none on home, or while
   * the transcript is drawn again.
   */
  history?: readonly string[];
  /** The page's own send in place of a conversation's: home's. */
  onSend?: SendTo;
}

/** What the view draws. A new object after every change, so React sees each one. */
export interface ComposerSnapshot {
  text: string;
  attached: Attachment[];
  /** The same images as `attached`, as the bare base64 the engine takes. */
  images: string[];
  menu: 'none' | 'commands' | 'files';
  sections: MenuSection[];
  /** The menu's rows in order, through every section: what the arrows move through and Enter picks from. */
  rows: MenuRow[];
  /** The highlighted row's place in `rows`. */
  selected: number;
  /** How many lines this composer has sent: the send button dips on each. */
  sends: number;
  /** A message is on its way: it was sent, and neither the queue nor the conversation shows it yet. */
  sending: boolean;
  /** Enter was pressed, and the message goes once its pictures are ready (stopSending). */
  waiting: boolean;
  /**
   * The box holds a message that was sent before, just as Up or Down filled it in; gone with any change to it, and once
   * the caret has moved (caretAt).
   */
  browsing?: Browsing;
  /** The suggestion that last filled the box, whose … the view selects; a new object each time one fills it. */
  suggestion?: { text: string; append?: boolean };
  /** The failed sends that came back to the head of the box (Unsent.returned). */
  returned?: Unsent['returned'];
  /** What a command the page carried out itself (/say) came to, until the next line or a press on Dismiss. */
  note?: string;
}

/** What the composer asks of the view it is drawn in. */
export interface ComposerView {
  /** Gives the message box the keyboard. */
  focus: () => void;
}

export interface ComposerController {
  /** The owner typed: the box holds `text` with the caret at `caret` (the end when absent). */
  type: (text: string, caret?: number) => void;
  /**
   * Enter or Send: the box empties at once, and the line goes, to wait its turn while another runs. A picture still on
   * its way into the box is waited for, and what does not fit one message stays in the box with the reason. So does a
   * message whose picture was refused only a moment ago, once.
   */
  submit: () => Promise<void>;
  /**
   * Runs a slash command picked in the action search, the way a typed one goes: to the conversation, to a new one from
   * home, or here (/say). What is in the box, the edit that is open and the menu stay as they are, and a command that
   * fails is said, not put in the box.
   */
  run: (line: string) => Promise<void>;
  /**
   * Stops an Enter that still waits for pictures: the message stays in the box. The composer does this itself when
   * the owner changes what the box holds or what it sends to, since they pressed Enter on something else.
   */
  stopSending: () => void;
  /** Up on an empty box while a turn runs: the newest queued message comes back. */
  recall: () => Promise<void>;
  /**
   * Up and Down through the messages sent here: the box shows the one before or after it, or is empty again past the
   * newest. The words go in through `put`, the view's own edit of the field, so that Command+Z undoes them; what the
   * field says of it (`type`) is no edit of the owner's. The pictures in the box stay.
   */
  browse: (step: BrowseStep, put?: (text: string) => void) => void;
  /**
   * Words of an answer go in as a quote, after what the box holds, through `put` as in `browse`. Not into a box that
   * home holds, or that shows an earlier message being edited: the quote was for the next one. Returns whether they did.
   */
  quote: (words: string, put?: (text: string) => void) => boolean;
  /**
   * The caret or the selection in the field changed. Moved from the end of a message that Up or Down filled in, it is
   * the owner's, and the arrows are the browser's until the box is empty or filled again. A field that does not show
   * the box's words yet says nothing.
   */
  caretAt: (field: Pick<HTMLTextAreaElement, 'value' | 'selectionStart' | 'selectionEnd'>) => void;
  /** The queued message at `index` comes back after what the box holds, or (`drop`) goes away with its images. */
  takeQueued: (index: number, o?: { drop?: boolean }) => Promise<void>;
  /** The queued message at `index`, left waiting by a turn that was stopped, goes now. */
  sendQueued: (index: number) => Promise<void>;
  /**
   * Files pasted, dropped or picked. The pictures are attached, one too large for the message beside the others made
   * smaller; one that cannot be, and a file that is no picture, is left out and named in the error line.
   */
  attach: (files: Iterable<File>) => Promise<void>;
  /**
   * A paste whose files the app is still reading (`coming`): attached as `attach` does, and an Enter meanwhile waits
   * for them. When there are none after all, the box takes what `without` makes of its words, if anything.
   */
  attachPasted: (
    coming: Promise<File[]>,
    without: (now: string) => { value: string; caret: number } | undefined,
  ) => Promise<void>;
  /**
   * Files dropped in the app, whose paths are being looked up (`coming`): `put` puts the mentions in the box, or false
   * when it can't, and then they follow the draft. An Enter meanwhile waits, and is held when a file was left out.
   */
  mention: (coming: Promise<Mentions>, put: (paths: string[]) => boolean) => Promise<void>;
  detach: (id: string) => void;
  dismissNote: () => void;
  /** Done in the viewer: the marked-up image takes the attachment's place, under the same id. */
  replaceAttachment: (id: string, picture: Picture) => void;
  /**
   * Shows `held` in the box, unsent: its text in place of the box's or after it (`append`), its images after the
   * box's or in their place (`replace`), with the failed sends `returned` says are at its head. A suggestion's … is
   * selected. The box takes the focus, unless what fills it is no doing of the owner's (`quiet`).
   */
  fill: (
    held: { text: string; images: string[]; suggested?: boolean; returned?: Unsent['returned'] },
    o?: { replace?: boolean; append?: boolean; quiet?: boolean },
  ) => void;
  /** Dictated words that came once the box had gone: they follow the draft, wherever that is kept now. */
  hear: (words: string) => void;
  /** Dictated words could not be written down: said here, or where the owner is once the box has gone. */
  unheard: (message: string) => void;
  /**
   * Sends through `send` in place of the page's target, or stops when undefined: Edit's send while it is open. What
   * comes late to the draft meanwhile goes to `aside`, which holds the draft: put in the edit, it would go with it.
   * A `send` that fails says why, and puts what it was given back itself.
   */
  divert: (send?: SendTo, aside?: (late: Late) => void) => void;
  /** A menu row goes in the box and the menu closes; the view puts the caret where the row says. */
  pick: (row: MenuRow) => void;
  /** The arrows move the highlight, round the ends. */
  moveSelection: (step: number) => void;
  /** The pointer moved the highlight. */
  select: (index: number) => void;
  closeMenu: () => void;
  /** The box took the focus, with the caret at `caret`: the menu comes back. */
  focused: (caret: number) => void;
  /** The box lost the focus: the menu closes, unless it went to one of the menu's rows (`keepMenu`). */
  blurred: (keepMenu?: boolean) => void;
  /** Called on every draw; it stores what it is given, and the first time puts back what was left unsent here. */
  setContext: (ctx: ComposerContext) => void;
  /**
   * The view is drawn: drafts waiting for this composer are taken now and as they arrive. Returns the way to stop.
   * Call it again when the conversation changes or the hold ends.
   */
  connect: (view: ComposerView) => () => void;
  getSnapshot: () => ComposerSnapshot;
  subscribe: (fn: () => void) => () => void;
  /** Drops any menu answer still on its way. */
  dispose: () => void;
}

const EMPTY: ComposerSnapshot = {
  text: '',
  attached: [],
  images: [],
  menu: 'none',
  sections: [],
  rows: [],
  selected: 0,
  sends: 0,
  sending: false,
  waiting: false,
};

/** Images that came as bare base64 (a draft, a failed send coming back), named by their place among `now`. */
const made = (data: readonly string[], first: number) => data.map((d, i) => attachmentFrom(d, first + i));

/** What failed, for the error line of another conversation than the one it was for. */
const MESSAGE_UNSENT = 'A message in another conversation was not sent. It is back in that conversation’s message box.';
const MOVED_UNSENT = 'A message was not sent, because its conversation is gone. It is in the message box on New.';
const HOME_UNSENT = 'Your message from New was not sent. It is back in the message box there.';
const EDIT_UNSENT = 'An edit in another conversation was not sent, so the message there is as it was.';
const QUEUED_UNSENT = 'A queued message in another conversation was not sent.';
const QUEUED_LEFT = 'A message in another conversation is still in its queue.';
const COMMAND_UNRUN = 'A command in another conversation did not run.';
const HOME_COMMAND_UNRUN = 'The command you picked on New did not run.';
/** What was in no message box when it failed, so it is in none now. */
const IN_NO_BOX = new Set([QUEUED_UNSENT, QUEUED_LEFT, COMMAND_UNRUN]);

const MOVED_UNTOLD =
  'Quail can’t tell whether your last message arrived, and its conversation is gone. It is in the message box on New.';
/** The same, by the sentence above, when the page can't tell what became of it (mayHaveArrived). */
const UNTOLD: Readonly<Record<string, string>> = {
  [MESSAGE_UNSENT]:
    'Quail can’t tell whether a message in another conversation arrived. It is back in that conversation’s message box.',
  [EDIT_UNSENT]: 'Quail can’t tell whether an edit in another conversation went through.',
  [QUEUED_UNSENT]: 'Quail can’t tell whether a queued message in another conversation was sent.',
  [QUEUED_LEFT]: 'Quail can’t tell whether a message in another conversation was taken out of its queue.',
  [COMMAND_UNRUN]: 'Quail can’t tell whether a command in another conversation ran.',
};

/**
 * What is said of a queued message taken back when the page can't tell whether it left the queue. It may be nowhere but
 * in the page's own copy of the queue, so its words are said in full.
 */
const maybeTaken = (words: string, ofWhich = '') =>
  `Quail can’t tell whether this message was taken out of the queue${ofWhich}: “${words}”. Look for it in the conversation before you write it again.`;

/** What is said of the lines that a command kept in the box (nextSend), and where the owner is once New has gone. */
const REST_HERE = 'A command goes on its own, so the rest is still here. Press Enter to send it.';
const REST_ON_NEW = 'A command goes on its own, so the rest is still in the message box on New.';

/** What is said of a command run from New while something is in the box, once the conversation it opens shows. */
const DRAFT_ON_NEW = 'What you were writing is still in the message box on New.';
/** What is said of a command picked while home opens a conversation, which would have opened another. */
const OPENING = 'The command did not run, because a conversation is opening. Try again there.';

/** What is said of an Enter that was still waiting for pictures when the owner left (UnsentStore.fail). */
const LEFT_WAITING = {
  here: 'This message was not sent, because you left while its pictures were being read. Press Enter to send it.',
  message:
    'A message in another conversation was not sent, because you left while its pictures were being read. It is in that conversation’s message box.',
  home: 'Your message from New was not sent, because you left while its pictures were being read. It is in the message box there.',
};
const PICTURE_UNATTACHED = 'A picture for another conversation was not attached.';
const FILE_UNMENTIONED = 'A file for another conversation was not mentioned.';
/** What is said of an Enter in the draft that was held for a picture an edit left to it (editPictureUnseen). */
const PICTURE_FROM_EDIT =
  'This message was not sent yet, because a picture you added while editing is now part of it. Press Enter to send both.';

/** One pick of files for an edit (editPicks). */
interface EditPick {
  joined: boolean;
  at: number;
}

/** Said when a message does not fit one frame, before anything is sent: the words and pictures are still in the box. */
export const TEXT_TOO_LONG =
  'This message is too long to send. Shorten it, or save the text as a file and name the file in your message.';
export const PICTURES_TOO_LARGE =
  'These pictures do not fit in one message with this text. Remove one, or send the text on its own first.';

/**
 * How long a refusal is on the page before the owner is taken to have seen it, in ms. Sooner than that, they pressed
 * Enter for a message with the picture in it, as they did when it was still being read.
 */
const SEEN_AFTER_MS = 1000;

/**
 * How long a picked file may take to be read, in ms. One in iCloud that isn't on this Mac is downloaded first, and one
 * on a server that has gone never comes: every later Enter would wait for it.
 */
const READ_LIMIT_MS = 30_000;

/** What `reading` resolves with, or undefined once it has taken too long. */
function inTime<T>(reading: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), READ_LIMIT_MS);
  });
  return Promise.race([reading, late]).finally(() => clearTimeout(timer));
}

/** What another conversation's box, or New's, says of a send that failed; `what` names it (UnsentStore.fail). */
function saidElsewhere(unsent: UnsentStore, sessionId: string | undefined, e: unknown, what: string): string {
  const followed = !IN_NO_BOX.has(what) && unsent.moved(sessionId);
  const [said, untold] = followed ? [MOVED_UNSENT, MOVED_UNTOLD] : [`${what} ${(e as Error).message}`, UNTOLD[what]];
  return mayHaveArrived(e) && untold ? untold : said;
}

const SPOKEN_UNSENT = 'What you said was not sent, because Talk ended first.';
const SPOKEN_UNSENT_ELSEWHERE =
  'What you said in another conversation was not sent, because you left it. It is in that conversation’s message box.';

/**
 * What was said in Talk and not sent goes into its conversation's box, or New's when that conversation is gone, and
 * the page says why: Talk has no box of its own to put it back in. `e` is why the engine refused it; without one, Talk
 * ended before it could be sent.
 */
export function giveBackSpoken(sessionId: string, text: string, e?: Error): void {
  unsentStore.arrive(sessionId, { text, attached: [], after: true, own: true });
  const ended = unsentStore.moved(sessionId) ? MOVED_UNSENT : SPOKEN_UNSENT_ELSEWHERE;
  const elsewhere = e ? saidElsewhere(unsentStore, sessionId, e, MESSAGE_UNSENT) : ended;
  unsentStore.fail(sessionId, e?.message ?? SPOKEN_UNSENT, elsewhere);
}

/** What was said and is lost, for a place that does not show the microphone it was said to. */
export const unheardLine = (message: string): string => `What you said last was not written down: ${message}`;

/** Counts the lines sent on this page, so messages that fail together come back in the order they were typed. */
let lines = 0;

/** A composer with an empty box. */
export function createComposer(deps: ComposerDeps): ComposerController {
  const { connection, onError } = deps;
  const readFile = deps.readFile ?? readImage;
  const shrink = deps.shrink ?? shrinkPicture;
  const defer = deps.defer ?? queueMicrotask;
  const drafts = deps.drafts ?? { take: takeDraft, subscribe: subscribeDraft };
  const sent = deps.sent ?? { remember: rememberSent, recalled: recalledSent };

  let snap = EMPTY;
  let ctx: ComposerContext = { held: false, queue: [] };
  let diverted: SendTo | undefined;
  let aside: ((late: Late) => void) | undefined;
  /** The draft as it was when a message began to be edited here, and what came late to it since. */
  let setAside: Unsent | undefined;
  /** Counts the edits opened, so an image picked before one is told from an image picked during it. */
  let edits = 0;
  let view: ComposerView | undefined;
  let focusedNow = false;
  /** The view is gone: another composer may be drawn for this conversation now. */
  let disposed = false;
  /** What was kept unsent here has been looked for, and what was found. */
  let restored = false;
  let restoredAs: Unsent | undefined;
  let connected = false;
  /** Words from the history are going into the field, which says so as if they were typed. */
  let filling = false;
  /**
   * The messages on their way (ComposerSnapshot.sending). The reply to one comes just ahead of the frame that puts it
   * in the queue or in the conversation, so after the reply `isShown` looks for that.
   */
  const onTheirWay = new Set<{ isShown: (page: ComposerContext) => boolean }>();
  /** How many times Up has asked for a queued message and has not heard. */
  let recalls = 0;
  /** The last Send of a queued message that is unanswered, with its id or place: pressed again, it is on its way. */
  let sendingQueued: { message: string | number } | undefined;
  /**
   * The pictures on their way into the box; each resolves with whether all of them were attached. They are the
   * conversation's, not this composer's: one that takes over from another waits for what was picked there.
   */
  const own = new Set<Promise<boolean>>();
  const arriving = () => deps.unsent?.arriving(ctx.sessionId) ?? own;
  /** Counts `coming` among the pictures on their way until it is done. */
  const awaited = (coming: Promise<boolean>) => {
    const there = arriving();
    there.add(coming);
    return coming.finally(() => there.delete(coming));
  };
  /** Counts the Enters that waited for pictures and what stopped one, so each knows whether it still holds. */
  let enters = 0;
  /**
   * When this box last said that a file was not attached, and where, until an Enter has been held for it
   * (refusedUnseen).
   */
  let lastRefusal: { sessionId?: string; at: number } | undefined;
  /**
   * The picks for an edit, from when their files begin to be read until the edit shows them, or an Enter in the draft
   * has been held for them. They go to the draft when the edit ends first (`joined`); `at` is when the box first
   * showed them there, Infinity until then.
   */
  const editPicks = new Set<EditPick>();
  /** When an edit that was sent last gave the box back to the draft, until the owner has changed it (draftUnseen). */
  let draftBack = Number.NEGATIVE_INFINITY;
  /** What onDraftChange last heard, so it hears each change once. */
  let told: Unsent = { text: EMPTY.text, attached: EMPTY.attached };
  /**
   * How many times the menu has been looked for. A look that waits on the engine (the command list, a path
   * search) is stale once a later one begins, and its answer is dropped: a pick, say, looks again for the line it put
   * in the box.
   */
  let looks = 0;
  /**
   * The commands for this opening of the slash menu, and the conversation and generation they were asked for. Kept
   * while the box starts with `/`, so typing a name asks once; dropped when it no longer does, so the next opening
   * asks again and shows a skill added or turned off since.
   */
  let listed: { sessionId?: string; generation: number; list: Promise<CommandEntry[]> } | undefined;
  const listeners = new Set<() => void>();

  /** What the box holds, as it is kept: with the failed sends back in it, so one that fails later finds its place. */
  function unsentNow(): Unsent {
    const { text, attached, returned } = snap;
    return { text, attached, ...(returned ? { returned } : {}) };
  }

  /**
   * Keeps what an owner who leaves now finds on coming back. While a message is edited the box holds that message, not
   * a draft: what the owner had written stays kept, with the images added since, which an edit can't send.
   */
  function keep() {
    const draft = setAside ? mergeLate(setAside, { text: '', attached: snap.attached, after: true }) : told;
    deps.unsent?.keep(ctx.sessionId, draft);
  }

  /** Tells the page about the change: onDraftChange first, when the box's words or images changed, then the view. */
  function notify() {
    if (snap.text !== told.text || snap.attached !== told.attached) {
      told = unsentNow();
      // A composer that is gone keeps nothing: the box it wrote to may be another's now.
      if (!disposed) keep();
      deps.onDraftChange?.(snap.text, snap.images);
    }
    for (const fn of [...listeners]) fn();
  }

  /** The commands for the menu now: this opening's, or asked for. A failed ask is dropped, so the next look retries. */
  function commands(): Promise<CommandEntry[]> {
    const { sessionId } = ctx;
    if (listed && listed.sessionId === sessionId && listed.generation === generation) return listed.list;
    const asked = {
      sessionId,
      generation,
      list: askForCommands(connection, sessionId).catch(() => {
        if (listed === asked) listed = undefined;
        return [];
      }),
    };
    listed = asked;
    return asked.list;
  }

  /** Changes the state without telling anyone yet. */
  function change(next: Partial<ComposerSnapshot>) {
    // The menu has closed for good once the box stops starting with /: a send, a pick of a path, the owner's edit.
    if (next.text !== undefined && !next.text.startsWith('/')) listed = undefined;
    const attached = next.attached ?? snap.attached;
    const sections = next.sections ?? snap.sections;
    snap = {
      ...snap,
      ...returnedAfter(next),
      ...(next.text === undefined || next.text === snap.text ? {} : { browsing: undefined }),
      ...next,
      images: attached === snap.attached ? snap.images : attached.map((a) => a.data),
      rows: sections === snap.sections ? snap.rows : sections.flatMap((s) => s.rows),
    };
  }

  /** The failed sends in the box once it shows `next`: none in an empty one, and their places in changed words. */
  function returnedAfter({ text = snap.text, attached = snap.attached }: Partial<ComposerSnapshot>) {
    if (!snap.returned || text === snap.text) return {};
    return { returned: text || attached.length ? returnedIn(text, snap.text, snap.returned) : undefined };
  }

  function set(next: Partial<ComposerSnapshot>) {
    change(next);
    notify();
  }

  function stopSending() {
    if (!snap.waiting) return;
    enters += 1;
    set({ waiting: false });
  }

  /** The box's words changed, by typing or otherwise: the menu follows them. */
  function setText(text: string, more: Partial<ComposerSnapshot> = {}, caret = text.length) {
    const was = snap.text;
    if (text !== was) stopSending();
    set({ ...more, text });
    if (text !== was && !filling) void lookup(text, caret);
  }

  /**
   * Counts a line as on its way, and returns what to call with its reply, or with nothing when it failed. The page
   * shows it once the queue, or for one that started a turn the conversation, is another than it was at the send: after
   * a lost connection that can be before the reply. One of quail's own commands is no message, and may reply minutes
   * later.
   */
  function goesOut(line: string): (reply?: Record<string, unknown>) => void {
    if (runsOwnCommand(line)) return () => {};
    const { queue, history } = ctx;
    const message = { isShown: (_: ComposerContext) => false };
    onTheirWay.add(message);
    change({ sending: true });
    return (reply) => {
      const started = typeof reply?.turnId === 'string';
      message.isShown = (page) => (reply?.queued ? page.queue !== queue : !started || page.history !== history);
      if (arrived()) notify();
    };
  }

  /**
   * Puts `text` in the box as the view's own edit of the field (`put`), which Command+Z takes back. What the field says
   * of it (`type`) is no edit of the owner's, so it looks for no menu, and one still being looked up was for what stood
   * here before.
   */
  function fillIn(text: string, put: (text: string) => void, browsing?: Browsing) {
    draftBack = Number.NEGATIVE_INFINITY;
    stopSending();
    filling = true;
    try {
      put(text);
    } finally {
      filling = false;
    }
    looks += 1;
    set({ text, browsing, menu: 'none' });
  }

  /** Drops what the page shows by now from the messages on their way. Whether that was the last of them. */
  function arrived(): boolean {
    for (const message of onTheirWay) if (message.isShown(ctx)) onTheirWay.delete(message);
    if (onTheirWay.size > 0 || !snap.sending) return false;
    change({ sending: false });
    return true;
  }

  /** What the box holds is the owner's own from here on: Up and Down move the caret in it. */
  function stopBrowsing() {
    if (snap.browsing) set({ browsing: undefined });
  }

  async function lookup(value: string, caret: number) {
    const look = ++looks;
    // Any space ends the command's name, a new line too: past it, Enter must send the line, not pick a row over it.
    if (value.startsWith('/') && !/\s/.test(value)) {
      const all = await commands();
      if (look !== looks) return;
      if (!focusedNow) return set({ menu: 'none' });
      const found = commandMenu(all, value, ctx.sessionId ? 'conversation' : 'home');
      return set({ menu: found.length ? 'commands' : 'none', sections: found, selected: 0 });
    }
    const mention = mentionAt(value, caret);
    const sessionId = ctx.sessionId;
    if (!mention || !sessionId) {
      if (snap.menu !== 'none') set({ menu: 'none' });
      return;
    }
    const r = await connection.request('files.complete', { sessionId, prefix: mention.prefix }).catch(() => undefined);
    if (look !== looks) return;
    if (!focusedNow) return set({ menu: 'none' });
    const paths = r?.paths ?? [];
    const rows = paths
      .slice(0, 12)
      .map((p) => ({ ...completeMention(value, mention, caret, p), label: nameInOneLine(p) }));
    set({ menu: paths.length ? 'files' : 'none', sections: [{ rows }], selected: 0 });
  }

  /**
   * Adds what comes late to the draft: this box's, the one set aside while a message is edited here, or the
   * conversation's own once the owner has left this composer.
   */
  function join(late: Late) {
    if (disposed && deps.unsent) return deps.unsent.arrive(ctx.sessionId, late);
    if (!diverted || !aside) return joinBox(late);
    // Kept as well: an owner who leaves without ending the edit finds the draft from there.
    setAside = mergeLate(setAside ?? { text: '', attached: [] }, late);
    keep();
    aside(late);
  }

  /** Adds what comes late to what the box shows, an edit included. */
  function joinBox(late: Late) {
    const { text, attached, returned } = mergeLate(snap, late);
    setText(text, { attached, returned });
  }

  /** Says what went wrong where the owner is: `message` on this conversation's page, or `elsewhere` on another. */
  function say(message: string, elsewhere: string) {
    if (!disposed || !deps.unsent) onError(message);
    else deps.unsent.fail(ctx.sessionId, message, elsewhere);
  }

  /** Says why a request failed; `what` names it, for a page that shows something else. */
  function complain(e: unknown, what: string) {
    const { message } = e as Error;
    say(message, deps.unsent ? saidElsewhere(deps.unsent, ctx.sessionId, e, what) : message);
  }

  /**
   * Says that files were left out; `what` says so first on another conversation's page. The box that says it, this one
   * or the one drawn since, holds a hasty Enter.
   */
  function complainRefused(refusal: string, what = PICTURE_UNATTACHED) {
    if (disposed && deps.unsent) deps.unsent.fail(ctx.sessionId, refusal, `${what} ${refusal}`, true);
    else sayRefused(refusal);
  }

  function sayRefused(refusal: string) {
    lastRefusal = { sessionId: ctx.sessionId, at: Date.now() };
    onError(refusal);
  }

  /**
   * Hands a line on: to `to` when there is one, else to the conversation (a `/` line as a command), whose reply it
   * returns. Rejects with why it went nowhere. It starts before this returns its promise, which submit relies on.
   */
  async function handOver(line: string, images: string[], to: SendTo | undefined, what: 'message' | 'command') {
    if (to) return void (await to(line, images));
    const { sessionId } = ctx;
    if (!sessionId) throw new Error('There is no conversation to send this to. Start one from New.');
    const refusal = deps.refusal?.(what);
    if (refusal) throw new Error(refusal);
    return sendLine(connection, sessionId, line, { images });
  }

  /**
   * Sends a line and its images: through a divert or the page's own send when there is one, else to the
   * conversation. A message's images are remembered beside its conversation (sent.ts) so the transcript can show them
   * under it: before the request, so they are known when the message shows; bound to the turn the reply names; and let
   * go when the send fails, since they are back in the box. The picture that /image takes is in no message. On a failure
   * the line and images go back in the box and onError says why. `was` is the line's place among the sends when it had come
   * back before, so it returns to where it was. The send starts before this returns its promise, which submit relies on.
   */
  async function deliver(line: string, images: string[], was?: number) {
    const { sessionId } = ctx;
    lines += 1;
    const place = was ?? lines;
    const editing = diverted !== undefined;
    const to = diverted ?? ctx.onSend;
    const taken = deps.onSending?.();
    const answered = goesOut(line);
    const isShown = sessionId && !to && images.length > 0 && !runsOwnCommand(line);
    const remembered = isShown ? sent.remember(sessionId, line, images) : undefined;
    let reply: Record<string, unknown> | undefined;
    try {
      const going = handOver(line, images, to, 'message');
      if (editing && !diverted) draftBack = Date.now();
      reply = await going;
    } catch (e) {
      answered();
      remembered?.failed();
      const back = { text: line, attached: made(images, 0) };
      // Edit puts its words back itself, and once its page has gone they are no draft: sent from the box, they would be
      // a new message. When the conversation is gone too, that is all they can be.
      if (!editing || deps.unsent?.moved(sessionId)) join({ ...back, place });
      complain(e, editing ? EDIT_UNSENT : sessionId ? MESSAGE_UNSENT : HOME_UNSENT);
      return;
    }
    answered(reply);
    if (reply) remembered?.answered(reply);
    taken?.();
  }

  /** ComposerController.run's work. Only what is said of the command touches this composer's state. */
  async function runCommand(line: string) {
    if (ctx.held) return onError(OPENING);
    const arg = sayArg(line);
    if (arg !== undefined && deps.say) return set({ note: deps.say(arg) });
    const { sessionId } = ctx;
    const taken = deps.onSending?.();
    try {
      await handOver(line, [], ctx.onSend, 'command');
    } catch (e) {
      return complain(e, sessionId ? COMMAND_UNRUN : HOME_COMMAND_UNRUN);
    }
    taken?.();
    // New's box went as its conversation opened, with a message half written in it.
    const writing = snap.text.trim() !== '' || snap.attached.length > 0;
    if (writing && disposed && !sessionId) deps.unsent?.fail(undefined, DRAFT_ON_NEW, DRAFT_ON_NEW);
  }

  /** Whether the pictures stay in the box when its line goes. Home and Edit take the line themselves, pictures too. */
  const keepsImages = () => !diverted && !ctx.onSend && takesNoImages(snap.text.trim());

  /** Whether what the box would send can go in one frame as it is. */
  const fitsMessage = () => imagesLength(keepsImages() ? [] : snap.images) <= messageRoom(snap.text);

  /**
   * Makes the box's pictures and the `added` ones fit one message, and says what came of it. Begun again when the
   * box's pictures change meanwhile (one removed, marked up, or attached by another paste): the shares were for those.
   */
  async function makeRoom(added: Attachment[], room: number): Promise<Fitted> {
    for (;;) {
      const box = snap.attached;
      const fitted = await fitTogether(box, added, room, shrink);
      if (box !== snap.attached) continue;
      if (fitted.box.some((a, i) => a !== box[i])) set({ attached: fitted.box });
      return fitted;
    }
  }

  /** The edit that is open, by its number: a picture picked now is for that one, or for the draft. */
  const editNow = () => diverted && edits;

  /**
   * Reads the files and adds the pictures to the box they were picked for (`edit`, editNow as they were picked), or to
   * the draft when that edit has ended. False when an Enter that waits for them is to be held: one of the files was
   * left out, or the draft has pictures it did not have as the Enter was pressed.
   */
  async function bringIn(files: File[], edit = editNow()): Promise<boolean> {
    const pick: EditPick = { joined: false, at: Infinity };
    if (edit) editPicks.add(pick);
    const pictures = files.filter(isPicture);
    const others = files.filter((f) => !isPicture(f)).map(({ name }) => ({ name, why: 'other' as const }));
    const first = snap.attached.length;
    const read = await Promise.all(pictures.map((file) => inTime(readFile(file).catch(() => ''))));
    const made = read.map((data, i) => attachmentFrom(data ?? '', first + i, pictures[i].name, pictures[i].type));
    const unread = made.flatMap(({ name, data }, i): Refused[] =>
      data ? [] : [{ name, why: read[i] === undefined ? 'slow' : 'unreadable' }],
    );
    const room = await makeRoom(
      made.filter((a) => a.data),
      messageRoom(),
    );
    const { added } = room;
    const refusal = refusalLine([...unread, ...room.refused, ...others]);
    const inEdit = edit && edit === editNow() && !disposed;
    // Nothing more to hold an Enter for: the edit shows them, or it is held for what is said of the refused ones.
    if (inEdit || refusal) editPicks.delete(pick);
    const late = { text: '', attached: added, after: true, fromEdit: editPicks.has(pick) };
    if (inEdit) joinBox(late);
    else join(late);
    if (!refusal) return !editPicks.has(pick) || !holdsWaiting(pick);
    complainRefused(refusal);
    return false;
  }

  /** Whether an Enter in the draft waits for pictures. */
  const draftWaits = () => snap.waiting && !diverted;

  /** A pick for an edit is in the draft: seen from now on, or from the end of the edit that is open. */
  function joinedDraft(pick: EditPick) {
    pick.joined = true;
    if (!diverted) pick.at = Date.now();
    editPicks.add(pick);
  }

  /** Whether an Enter waits in the draft that a pick for an edit has just joined: it is held for that, and told why. */
  function holdsWaiting(pick: EditPick): boolean {
    joinedDraft(pick);
    const waits = disposed ? deps.unsent?.waits(ctx.sessionId) : draftWaits();
    if (!waits) return false;
    editPicks.delete(pick);
    complain(new Error(PICTURE_FROM_EDIT), MESSAGE_UNSENT);
    return true;
  }

  /**
   * attachPasted's work: the paste's files, or the box's words with the paste in them when there were none. The words
   * of a paste for an edit that has ended go with that edit, as the words typed there do.
   */
  async function bringPasted(...[coming, without]: Parameters<ComposerController['attachPasted']>): Promise<boolean> {
    const edit = editNow();
    const files = await coming;
    if (files.length) return bringIn(files, edit);
    const ended = edit && edit !== editNow();
    const words = disposed || ctx.held || ended ? undefined : without(snap.text);
    if (!words) return true;
    // Not setText: an Enter that waits was pressed after the paste, so the words go with it and stop nothing.
    set({ text: words.value });
    void lookup(words.value, words.caret);
    return true;
  }

  /**
   * mention's work: false when an Enter that waits is to be held, since a file was left out. Mentions for a box that
   * has gone, or for an edit that has ended, go to the draft.
   */
  async function bringMentions(...[coming, put]: Parameters<ComposerController['mention']>): Promise<boolean> {
    const edit = editNow();
    const { paths, pathless, refusal } = await coming;
    const isHere = !disposed && !ctx.held && (!edit || edit === editNow());
    if (paths.length && !(isHere && put(paths)))
      join({ text: withMentions('', 0, paths).value.trim(), attached: [], after: true });
    if (refusal) complainRefused(refusal, FILE_UNMENTIONED);
    const all = pathless.length === 0 || (await bringIn(pathless, edit));
    return all && !refusal;
  }

  /** Gives the room of a picture that was removed to the ones made smaller beside it. An Enter waits for it. */
  function shareAgain() {
    if (!snap.attached.some((a) => a.whole)) return;
    void awaited(makeRoom([], messageRoom()).then(() => true));
  }

  /**
   * Whether an Enter comes too soon after a picture was refused to have been pressed for the message without it. It is
   * held once: the reason is on the page, which a send would clear, and the next Enter goes.
   */
  function refusedUnseen(): boolean {
    const refusal = lastRefusal;
    lastRefusal = undefined;
    if (!refusal || refusal.sessionId !== ctx.sessionId || keepsImages()) return false;
    return Date.now() - refusal.at < SEEN_AFTER_MS;
  }

  /**
   * Whether an Enter in the draft comes too soon for the owner to have seen a picture that an edit left to it, one
   * still being read included. It is held once, and told why.
   */
  function editPictureUnseen(): boolean {
    if (diverted || keepsImages()) return false;
    const unseen = [...editPicks].some((pick) => Date.now() - pick.at < SEEN_AFTER_MS);
    editPicks.clear();
    if (unseen) onError(PICTURE_FROM_EDIT);
    return unseen;
  }

  /**
   * Whether an Enter is the second press of the one that sent an edit: the box holds the draft again by then, which the
   * owner did not mean to send.
   */
  const draftUnseen = () => Date.now() - draftBack < DOUBLE_PRESS_MS;

  /** The owner has changed the pictures in the box, so they have seen the ones there. */
  function sawPictures() {
    for (const pick of editPicks) if (pick.at !== Infinity) editPicks.delete(pick);
  }

  /**
   * Waits until the box can go in one message. False when it can't, and the page has said why, or when it should not
   * any more: the owner has changed it, or turned to an edit, another conversation or another page meanwhile.
   */
  async function waitToSend(): Promise<boolean> {
    const { sessionId } = ctx;
    enters += 1;
    const enter = enters;
    const stopped = () => enter !== enters || ctx.sessionId !== sessionId;
    set({ waiting: true });
    const ready = await readyToSend(stopped);
    if (enter === enters) set({ waiting: false });
    if (stopped()) return false;
    if (!ready) {
      // This Enter was held for a picture refused while it waited, so the next one goes.
      lastRefusal = undefined;
      return false;
    }
    // The owner may have come back meanwhile and changed it or pressed Enter again, in the box drawn since.
    if (disposed && deps.unsent?.get(sessionId)?.text === snap.text && !deps.unsent.waits(sessionId))
      deps.unsent.fail(sessionId, LEFT_WAITING.here, sessionId ? LEFT_WAITING.message : LEFT_WAITING.home);
    return !disposed;
  }

  /** waitToSend's wait: whether what the box holds fits one message now. It says nothing once it is `stopped`. */
  async function readyToSend(stopped: () => boolean): Promise<boolean> {
    while (arriving().size) {
      const all = await Promise.all(arriving());
      if (stopped() || all.includes(false)) return false;
    }
    if (fitsMessage()) return true;
    const room = messageRoom(snap.text);
    if (room <= 0) {
      complain(new Error(TEXT_TOO_LONG), MESSAGE_UNSENT);
      return false;
    }
    const { fits } = await makeRoom([], room);
    if (!fits && !stopped()) complain(new Error(PICTURES_TOO_LARGE), MESSAGE_UNSENT);
    return fits;
  }

  /**
   * What a recall brought back, or undefined when nothing was queued or the request failed, and the page said why.
   * `words` are the message's, when they are to come back here.
   */
  async function recalled(params: { sessionId: string; index?: number; text?: string }, words?: string) {
    const reply = await connection.request('queue.recall', params).catch((e) => {
      if (words && mayHaveArrived(e)) say(maybeTaken(words), maybeTaken(words, ' of another conversation'));
      else complain(e, QUEUED_LEFT);
      return undefined;
    });
    const back = recalledFrom(reply);
    // The message will not show now, so its images are not on their way to it.
    if (back) sent.recalled(params.sessionId, back.text, back.images);
    return back;
  }

  /**
   * Whether the line was the page's own to carry out: /say, outside an edit. Nothing leaves the page, so what is
   * attached waits for the next message, as with quail's own commands.
   */
  function saidHere(): boolean {
    const { send, left } = nextSend(unsentNow(), true);
    const arg = diverted ? undefined : sayArg(send.text);
    if (arg === undefined || !deps.say) return false;
    looks += 1;
    set({ text: left.text, returned: left.returned, menu: 'none', note: deps.say(arg) });
    return true;
  }

  /**
   * Takes from the box what one Enter sends, and sends it. What a command among several lines keeps apart waits for the
   * next Enter (nextSend). What one of quail's own commands does not take (takesNoImages) stays in the box.
   */
  async function sendBox() {
    const { send, left } = nextSend(unsentNow(), keepsImages());
    const line = send.text.trim();
    if (!line || ctx.held) return;
    const { text, attached, returned } = left;
    // Taken out before anything else, so a second Enter never sends the same line again.
    change({ text, attached, returned, menu: 'none', sends: snap.sends + 1, note: text ? REST_HERE : undefined });
    looks += 1;
    const was = send.returned?.[0]?.place;
    // The send starts first: a divert (Edit) hears it before it hears the box empty.
    const delivering = deliver(
      line,
      send.attached.map((a) => a.data),
      Number.isFinite(was) ? was : undefined,
    );
    notify();
    await delivering;
    // New's box went as its conversation opened.
    if (text && disposed && !ctx.sessionId) deps.unsent?.fail(undefined, REST_HERE, REST_ON_NEW);
  }

  function fill(
    held: { text: string; images: string[]; suggested?: boolean; returned?: Unsent['returned'] },
    o: { replace?: boolean; append?: boolean; quiet?: boolean } = {},
  ) {
    if (ctx.held) return;
    stopSending();
    stopBrowsing();
    const draft = { text: held.text, append: o.append };
    const first = o.replace ? 0 : snap.attached.length;
    const attached = filledImages(snap.attached, { replace: o.replace, images: made(held.images, first) });
    setText(filledText(snap.text, draft), {
      attached,
      ...(o.replace ? { returned: held.returned } : {}),
      ...(held.suggested ? { suggestion: { text: held.text, append: o.append } } : {}),
    });
    if (!o.quiet) view?.focus();
  }

  return {
    type(text, caret) {
      if (ctx.held) return;
      draftBack = Number.NEGATIVE_INFINITY;
      setText(text, {}, caret ?? text.length);
    },

    async submit() {
      // A blank box has nothing to wait with: words typed later would go without an Enter of their own.
      if (snap.waiting || ctx.held || !snap.text.trim() || draftUnseen()) return;
      if (saidHere()) return;
      if (refusedUnseen() || editPictureUnseen()) return;
      const waits = (arriving().size > 0 && !keepsImages()) || !fitsMessage();
      if (waits && !(await waitToSend())) return;
      await sendBox();
    },

    run: runCommand,

    stopSending,

    async recall() {
      const { sessionId } = ctx;
      if (!sessionId || ctx.held) return;
      recalls += 1;
      const back = await recalled({ sessionId }, ctx.queue.at(-1));
      recalls -= 1;
      if (!back) return;
      join({ text: back.text, attached: made(back.images, 0) });
    },

    browse(step, put = () => {}) {
      // The queued message on its way back would land beside an old one, and both would go with the next Enter.
      if (ctx.held || diverted || recalls > 0) return;
      const next = browse(snap.browsing, step, ctx.history ?? []);
      if (next) fillIn(next.text, put, next.browsing);
    },

    quote(words, put = () => {}) {
      if (ctx.held || diverted) return false;
      fillIn(quotedAfter(snap.text, words), put);
      return true;
    },

    caretAt({ value, selectionStart }) {
      if (snap.browsing && value === snap.text && selectionStart < value.length) stopBrowsing();
    },

    async takeQueued(index, o = {}) {
      const { sessionId } = ctx;
      const params = sessionId ? queuedRecall(sessionId, ctx.queue, index, ctx.queueIds) : undefined;
      if (!params || ctx.held) return;
      const back = await recalled(params, o.drop ? undefined : params.text);
      // The pressed row leaves the page, so the keyboard goes on in the box.
      view?.focus();
      if (!back || o.drop) return;
      join({ text: back.text, attached: made(back.images, snap.attached.length), after: true, own: true });
    },

    async sendQueued(index) {
      const { sessionId } = ctx;
      const params = sessionId ? queuedRecall(sessionId, ctx.queue, index, ctx.queueIds) : undefined;
      const press = { message: params?.id ?? index };
      // Pressed twice, a message goes once. Another one goes too: of several, the engine takes the last.
      if (!params || press.message === sendingQueued?.message) return;
      sendingQueued = press;
      const taken = deps.onSending?.();
      // The pressed row leaves the page, so the keyboard goes on in the box.
      view?.focus();
      try {
        await connection.request('queue.send', params);
        taken?.();
      } catch (e) {
        complain(e, QUEUED_UNSENT);
      } finally {
        if (sendingQueued === press) sendingQueued = undefined;
      }
    },

    async attach(files) {
      const all = [...files];
      if (!all.length || ctx.held) return;
      stopSending();
      await awaited(bringIn(all));
    },

    async attachPasted(coming, without) {
      if (ctx.held) return;
      stopSending();
      await awaited(bringPasted(coming, without));
    },

    async mention(coming, put) {
      if (ctx.held) return;
      stopSending();
      await awaited(bringMentions(coming, put));
    },

    detach(id) {
      if (ctx.held) return;
      stopSending();
      sawPictures();
      const index = snap.attached.findIndex((a) => a.id === id);
      set({
        attached: snap.attached.filter((a) => a.id !== id),
        returned: withoutImage(snap.returned, index),
      });
      shareAgain();
      // Its buttons are gone with it; the message box is where the owner was.
      view?.focus();
    },

    dismissNote() {
      set({ note: undefined });
    },

    replaceAttachment(id, picture) {
      if (ctx.held) return;
      stopSending();
      sawPictures();
      set({ attached: snap.attached.map((a) => (a.id === id ? { ...picture, id, edited: true } : a)) });
    },

    fill,

    hear(words) {
      const text = words.trim();
      if (text) join({ text, attached: [], after: true });
    },

    unheard(message) {
      if (!disposed || !deps.unsent) return onError(message);
      const line = unheardLine(message);
      deps.unsent.fail(ctx.sessionId, line, line);
    },

    divert(send, holds) {
      // Edit names its send again after each change it hears of: only opening or ending an edit is news.
      if (send !== diverted) stopSending();
      if (send && !diverted) stopBrowsing();
      if (send && !diverted) {
        edits += 1;
        setAside = unsentNow();
      }
      if (!send) setAside = undefined;
      const ended = diverted && !send;
      diverted = send;
      aside = holds;
      // What joined the draft while it was set aside shows only now.
      if (ended) for (const pick of editPicks) if (pick.joined && pick.at === Infinity) joinedDraft(pick);
    },

    pick(row) {
      if (ctx.held) return;
      setText(row.value, { menu: 'none' }, row.caret ?? row.value.length);
    },

    moveSelection(step) {
      const n = snap.rows.length;
      if (!n) return;
      set({ selected: (snap.selected + step + n) % n });
    },

    select(index) {
      set({ selected: index });
    },

    closeMenu() {
      if (snap.menu !== 'none') set({ menu: 'none' });
    },

    focused(caret) {
      focusedNow = true;
      // A path or a mention in a message that was sent is nothing the owner is typing.
      if (!snap.browsing) void lookup(snap.text, caret);
    },

    blurred(keepMenu = false) {
      focusedNow = false;
      if (!keepMenu && snap.menu !== 'none') set({ menu: 'none' });
    },

    setContext(next) {
      // It was said where it was typed.
      if (next.sessionId !== ctx.sessionId && snap.note) change({ note: undefined });
      // After /clear the messages are another conversation's too.
      const gone = next.sessionId !== ctx.sessionId || next.history?.length === 0;
      if (gone && snap.browsing) change({ browsing: undefined });
      ctx = next;
      arrived();
      if (restored) return;
      restored = true;
      restoredAs = deps.unsent?.get(next.sessionId);
      if (restoredAs && snap.text === '' && snap.attached.length === 0) {
        change({ text: restoredAs.text, attached: restoredAs.attached, returned: restoredAs.returned });
      }
    },

    connect(shown) {
      view = shown;
      disposed = false;
      // A send can fail between the first draw, which put back what was kept, and now.
      const kept = connected ? undefined : deps.unsent?.get(ctx.sessionId);
      if (kept && kept !== restoredAs && kept !== told) {
        change({ text: kept.text, attached: kept.attached, returned: kept.returned });
      }
      connected = true;
      let failure = '';
      const error = (message: string, refused?: boolean) => {
        failure = `${message} `;
        if (refused) sayRefused(message);
        else onError(message);
      };
      const add = (late: Late) => {
        join(late);
        // The composer that read them holds an Enter that waits (holdsWaiting); this one holds the next.
        if (late.fromEdit && !draftWaits()) joinedDraft({ joined: true, at: Infinity });
      };
      const gone = deps.unsent?.live(ctx.sessionId, { add, error, waits: draftWaits });
      const dropped = droppedLine(kept);
      if (dropped) {
        onError(`${failure}${dropped}`);
        deps.unsent?.keep(ctx.sessionId, unsentNow());
      }
      // What was put back as the composer was first drawn is news to the page.
      if (snap.text !== told.text || snap.attached !== told.attached) notify();
      // A suggested prompt shows in the box, unsent; the first message home handed this conversation is sent, by the
      // same path as Enter, so a failure leaves it here with this conversation's error line. The draft is taken, so
      // it goes once however often this runs. The send waits a microtask: React connects the composer just before
      // Conversation subscribes to the effects a command asks for (/settings), in one flush, so the reply can never
      // arrive before the subscription.
      const take = () => {
        if (ctx.held) return;
        const draft = drafts.take(ctx.sessionId);
        if (!draft) return;
        if (!draft.send) return fill(draft, draft);
        shown.focus();
        const keepsImages = takesNoImages(draft.text);
        if (keepsImages) join({ text: '', attached: made(draft.images, snap.attached.length), after: true });
        defer(() => {
          void deliver(draft.text, keepsImages ? [] : draft.images);
          notify();
        });
      };
      take();
      const stop = drafts.subscribe(take);
      return () => {
        stop();
        gone?.();
        if (view === shown) view = undefined;
      };
    },

    getSnapshot: () => snap,

    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },

    dispose() {
      disposed = true;
      looks += 1;
      view = undefined;
    },
  };
}

/**
 * The page's composer: `given` when the page made one (a conversation shares it with Edit), else one of its own,
 * made once. Its callbacks are the latest render's.
 */
export function useComposerController(deps: ComposerDeps, given?: ComposerController): ComposerController {
  const latest = useRef(deps);
  latest.current = deps;
  const [own] = useState(() =>
    given
      ? undefined
      : createComposer({
          ...deps,
          connection: {
            request: ((method: never, params: never) =>
              latest.current.connection.request(method, params)) as Connection['request'],
          },
          onError: (message) => latest.current.onError(message),
          onSending: () => latest.current.onSending?.() ?? (() => {}),
          refusal: (what) => latest.current.refusal?.(what),
          say: deps.say && ((arg) => latest.current.say?.(arg)),
          unsent: deps.unsent ?? unsentStore,
          onDraftChange: (text, images) => latest.current.onDraftChange?.(text, images),
        }),
  );
  return given ?? (own as ComposerController);
}

/** What `composer` holds now, redrawn on each change. */
export function useComposerSnapshot(composer: ComposerController): ComposerSnapshot {
  return useSyncExternalStore(composer.subscribe, composer.getSnapshot, composer.getSnapshot);
}
