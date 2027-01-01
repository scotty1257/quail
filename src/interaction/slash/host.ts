import type { Session } from '../../agent/session';
import type { TomlScalar } from '../../config/edit';
import type { OfferedModels } from '../modellist';
import type { TurnPins } from '../turnpins';

/** How a notice reads: the terminal colours it, the browser styles it. */
export type Tone = 'info' | 'warn' | 'error' | 'ok';

/** What showing the viewer window did: a page already shows it, the browser opened it, or the owner must open the URL. */
export type ViewerShown = { kind: 'connected' } | { kind: 'opened' } | { kind: 'unopened'; url: string };

/** One row of a list the front end shows for the owner to pick from. */
export interface PickItem {
  label: string;
  value: string;
  hint?: string;
  /**
   * A sentence about the row, which the terminal shows dimmed on the line under it (a saved conversation's
   * description). The hub's prompt.requested frame does not carry it: its clients list conversations on a page.
   */
  detail?: string;
  /** What the row stands under in the terminal's list: rows of one heading are together. Not in the frame either. */
  heading?: string;
}

/** A local model the /model list offers, for a front end that has a richer model browser than a plain pick. */
export interface ModelChoices {
  /** Installed models in quail's llama-server folder (src/models/local.ts), first in the list. */
  local: import('../../models/local').LocalModel[];
  /** Everything else: Ollama models, configured hosted models, catalogues and "Connect …" rows. */
  others: PickItem[];
  /** Apply a chosen value (a model name, or `__connect:<provider>`). */
  select: (value: string) => void;
}

/** What goes with the message of a retry or an edit (CommandHost.prepare). */
export interface SendAgain {
  images?: string[];
  /** The text is the owner's, so what it names is attached, less `unread`; without it nothing is. */
  own?: boolean;
  unread?: string[];
  /** What they typed for text they didn't write, or not all of, to keep with the message (StoredMessage.typedLine). */
  typedLine?: string;
  /** What the transcript shows for a prompt of quail's own (StoredMessage.label), which a retry keeps. */
  label?: string;
  /** The model and thinking its command names, for that turn alone. */
  pins?: TurnPins;
  /** How many of its images are gone, for the model to be told again (StoredMessage). */
  imagesGone?: number;
  /** It carries on the work before it (StoredMessage.steers). */
  steers?: true;
}

/**
 * What a slash command can ask of the front end running it. The terminal implements it over Ink (src/ui/slash.ts),
 * the session hub over the protocol (prompts become prompt.requested, output command.output). Commands never touch
 * a screen, a clipboard or a file the owner picks except through here.
 */
export interface CommandHost {
  /** The session as it is when the command runs. */
  session(): Session;
  /** Whether a turn, or a command that holds the conversation, is running now, however long ago this one was typed. */
  busy(): boolean;
  /** Whether the conversation is closing or closed, where a client can close it under a command (busy is true then). */
  closing?(): boolean;
  /** Every command for /help: the built-ins, then custom commands and skills that don't shadow one. */
  commands(): [string, string][];
  /** The front end's keys for /help, as Markdown list items; without them /help lists the terminal's. */
  shortcuts?: readonly string[];
  /** Show Markdown in the transcript. Display only: it never enters the conversation. */
  say(markdown: string): void;
  /** Say one line about what the command did, in its tone; without one it is information. */
  notice(text: string, tone?: Tone): void;
  /**
   * Say why the command did nothing to the one who typed it, and to nobody else: for a client whose transcript others
   * read too. Without it that is a notice.
   */
  refuse?(why: string): void;
  /**
   * Whether whoever typed the command may save that setting in config.toml. When they may not, they are told why, as with
   * `refuse`, and the command does nothing. For a client that may be anywhere; without it they are at this machine.
   */
  maySave?(key: string, value: TomlScalar): boolean;
  /** Ask the owner to choose from a list; undefined when they cancel. */
  pick(p: { title: string; items: PickItem[] }): Promise<string | undefined>;
  /**
   * Ask the owner to decide before something is overwritten or allowed. `patch` is a git-style diff of what would be lost
   * (the front end colours it); `body` is plain text. The first choice is the one that Enter and Esc take, so it changes
   * nothing. Resolves to a choice's value; 'cancel' or undefined both mean no.
   */
  confirm(p: {
    title: string;
    body?: string;
    patch?: string;
    choices: { label: string; value: string }[];
  }): Promise<string | undefined>;
  /** Open one of the front end's own surfaces: the settings page, the model list, the key entry, the last output. */
  open(surface: 'settings' | 'models' | 'connect' | 'output', arg?: string): void;
  /**
   * The richer model browser, where the front end has one (the terminal's, with Hugging Face search and downloads).
   * Without it /model falls back to `pick`.
   */
  browseModels?(choices: ModelChoices): void;
  /**
   * Open the front end's own view of where the context goes (/context): the terminal's panel, the page's popover.
   * Without it /context prints the Markdown report.
   */
  showContext?(): void;
  /** Open the front end's own panel of the model's values (/tune); without it /tune prints them as Markdown. */
  showTune?(): void | Promise<void>;
  /**
   * Open the front end's own page about what quail does by itself (/assistant). Without it /assistant lists it, and
   * asks before it allows anything, but only in a terminal (`tty`).
   */
  showAssistant?(): void;
  /** Open the front end's own view of what changed (/diff); without it, or given a scope, /diff prints the patch. */
  showChanges?(): void;
  /**
   * Show the drawing with this job id (src/images/pictures.ts) in the transcript as it is made. For a front end that
   * follows the jobs itself: the conversation stays free meanwhile. Without it /image waits, and says where the file is.
   */
  showDrawing?(jobId: string): void;
  /** The models this engine offers, for checking a typed `/model <name>`. Defaults to the real list; the engine's tests replace it. */
  offeredModels?(wanted: string[]): Promise<OfferedModels>;
  /** Make another session the current one (/resume, /code, /chat). */
  replaceSession(next: Session): void;
  /**
   * Open a copy of the conversation beside it, for the owner to go on in (/fork), and say `said` there. For a client
   * where others can have the conversation open: it stays theirs as it is, and only who typed the command moves to the
   * copy. Resolves to why the copy could not be opened, and where it is, when it could not. Without it the copy takes
   * the conversation's place (replaceSession).
   */
  openBeside?(copy: Session, said: string): Promise<string | undefined>;
  /**
   * Start a new, empty conversation (/clear). What was said so far is kept as a saved conversation, and its memory
   * capture is not lost. The terminal gives the session a new id; a client that has the conversation open by its id
   * keeps the id and moves the old conversation to another (Session.clear). Rejects, with a sentence to show, when
   * the old conversation could not be set aside, and then nothing has changed.
   */
  clearConversation(): void | Promise<void>;
  /**
   * Redraw the transcript from the current session (after /retry, /rewind, /resume), or leave it empty ('blank',
   * after /clear). Resolves once it is drawn, so a notice after it lands below the replayed conversation.
   */
  resetTranscript(how?: 'replay' | 'blank'): Promise<void>;
  /**
   * Get a message ready to send, ahead of a cut (/retry, /edit): everything this front end does to a typed message
   * that can refuse it (attaching @files and images, checking the model can see images, the UserPromptSubmit
   * hooks). Resolves to `send`, which starts the turn without asking any of that again, or to `refused`, the
   * sentence to show; then nothing has been changed. Without it the message goes through `submit`, unchecked.
   *
   * `stop` is aborted when the owner stops the message once it is ready. A command that has changed nothing yet gives
   * it up. One that has goes on, and `send` starts the turn as a stopped one.
   */
  prepare?(text: string, opts?: SendAgain): Promise<{ send: () => void; stop?: AbortSignal } | { refused: string }>;
  /**
   * Put text in the prompt box for the owner to change (/edit). Resolves to what they sent with Enter, or undefined
   * when they pressed Esc. Only a front end that can hand its prompt box over has it; without it /edit says so.
   */
  compose?(p: { title: string; text: string; isTyped: (text: string) => boolean }): Promise<string | undefined>;
  /** Something the status line shows changed (mode, grounding). */
  refresh(): void;
  /** Send text as the owner's message, through the normal path (so @mentions are attached). */
  submit(text: string, opts?: { images?: string[] }): Promise<void>;
  setAuto(on: boolean): void;
  setPlanMode(on: boolean): void;
  /** Put text on the clipboard, then say `done` ("Copied answer (15 chars)"); say why instead when it can't. */
  copy(text: string, done: string): void;
  /**
   * Keep a file for the owner: written beside the session in the terminal, downloaded in the browser. `mime` is the
   * file's type (`text/html`, `text/markdown`), which a browser needs to download it as the right kind of file.
   */
  save(name: string, text: string, mime?: string): void;
  /** Show a diff (git patch text) in the transcript. */
  diff(patch: string): void;
  /**
   * Mark the front end busy while `run` works (/compact, /image, /tell-me-when, /rewind and /retry putting files back), and pick up the
   * messages queued meanwhile after it; one a stopped turn left waiting on a page still waits for the owner. `next`
   * gets what `run` resolved with once the conversation is free again: a turn it starts goes ahead of what was queued.
   * The signal is aborted when the owner stops it (Esc in the terminal, Stop on a page) or the conversation closes, as
   * a turn's is; files that have begun to go back all go back. `run` says how far it is with `tell`, where the front
   * end shows that.
   */
  working<T>(
    phase: 'compacting' | 'rewinding' | 'drawing' | 'asking',
    run: (signal: AbortSignal, tell?: (words: string) => void) => Promise<T>,
    next?: (result: T) => void,
  ): Promise<T>;
  /** Quit (/exit). */
  leave(): Promise<void>;
  /**
   * Whoever typed the command is at the computer quail runs on: the terminal, or the desktop app's own window. Absent
   * for a browser, which may be anywhere and anyone's, so what would change that computer itself is refused.
   */
  atThisMachine?: boolean;
  /**
   * The pictures attached to the line, in base64: only /image takes one, and any other command leaves them. They came
   * over the wire, so what each one is shows in its bytes.
   */
  images?: readonly string[];
  /** A path to a picture without an `@` is one the owner dropped in or pasted, as it is in a message (Sender). */
  barePaths?: boolean;
  /** The terminal, for checks that ask it something (/doctor); absent in a browser. */
  tty?: NodeJS.WriteStream;
  /**
   * Show the conversation's 3D part in a viewer window of the front end's own: the interactive terminal's, which opens
   * a page in the browser (src/web/termviewer.ts). Absent where a page already shows it, and in headless runs.
   */
  showViewer?(): Promise<ViewerShown>;
}

/** What a command handler gets: the host and the line it was typed as. */
export interface CommandContext {
  host: CommandHost;
  /** The command word as typed (`/model`). */
  cmd: string;
  /** The arguments as typed, for free text (`/rename`, custom commands). */
  args: string;
  /** The arguments trimmed, for keyword commands. */
  arg: string;
  /** The trimmed arguments split on whitespace. */
  rest: string[];
}

export type CommandHandler = (ctx: CommandContext) => void | Promise<void>;

/**
 * Whether a command that waits for idle may still go on after it waited itself (for the owner's choice, a list). It
 * was idle when it was typed, but a message typed meanwhile, or sent from another device, starts a turn: what was
 * chosen would then change the files, the conversation or the model under it. Closing the conversation ends the wait
 * too. Says so when it may not.
 */
export function stillIdle(ctx: CommandContext): boolean {
  const why = overtaken(ctx);
  if (why) ctx.host.notice(why, 'warn');
  return !why;
}

/** Why a command that waited may not go on (stillIdle), for one that says so itself; undefined when it may. */
export function overtaken({ host, cmd }: CommandContext): string | undefined {
  if (!host.busy()) return undefined;
  if (host.closing?.()) return `The conversation was closed before ${cmd} could finish, so nothing was changed.`;
  return `quail started working before ${cmd} could finish, so nothing was changed. Run ${cmd} again when quail is done.`;
}

/** Says why a command did nothing: to who typed it alone where others read the transcript too, or as a notice. */
export function refuse(host: CommandHost, why: string, tone: Tone = 'warn'): void {
  if (host.refuse) host.refuse(why);
  else host.notice(why, tone);
}

/**
 * What an `on`/`off` argument asks for: '' toggles, 'on' and 'off' name the state, and any other word is undefined so
 * the command can say how to use it. Commands compare the result with their current state, so `/auto off` while auto
 * mode is already off does nothing, where a bare toggle would turn it on.
 */
export function onOff(arg: string): 'on' | 'off' | 'toggle' | undefined {
  if (arg === '') return 'toggle';
  if (arg === 'on' || arg === 'off') return arg;
  return undefined;
}

/** The state an `on`/`off` argument wants, given the current one; undefined for any other word. */
export function wantedOn(arg: string, current: boolean): boolean | undefined {
  const want = onOff(arg);
  if (want === undefined) return undefined;
  return want === 'toggle' ? !current : want === 'on';
}
