import type { RefObject } from 'react';
import type { Session } from '../../agent/session';
import type { Config, Mode } from '../../config';
import type { ContextBreakdown } from '../../interaction/contextview';
import type { ViewerShown } from '../../interaction/slash';
import type { SendAgain } from '../../interaction/slash/host';
import type { TuneView } from '../../models/tune';
import type { SelectItem } from '../components';
import type { ConflictPrompt } from '../conflict';
import type { Followup } from '../followups';
import type { ModelBrowser } from '../modelbrowser';
import type { Transcript } from '../transcript';
import type { Phase, TurnOptions } from '../turn';

/** A list to choose from, shown in place of the input until something is picked or esc cancels. */
export type Picker = {
  title: string;
  items: SelectItem<string>[];
  /** What typing leaves of the items, where that isn't the plain filter (Select's `search`). */
  search?: (items: SelectItem<string>[], typed: string) => SelectItem<string>[];
  onSelect: (v: string) => void;
};

/**
 * The prompt box lent out until Enter or esc, with the draft put by: to a message that is changed (/edit), or for the
 * words that an action of ctrl+p's needs. `onDone` gets what was sent, or undefined for esc.
 */
export type EditPrompt = {
  /** Changes each time the box is opened or put back, so it is drawn fresh, holding `text`. */
  id: number;
  title: string;
  /** What Enter and esc do here, on the line above the box. */
  keys: string;
  text: string;
  /** What the box says while it is empty; left out, what the prompt says. */
  placeholder?: string;
  /** Why this text can't be sent from here, if so: it stays in the box. */
  refusal?: (text: string) => string | undefined;
  /** Whether what is sent is all the owner's words, and may be offered again by ↑ (isTypedAsItStands). */
  isTyped: (text: string) => boolean;
  onDone: (text: string | undefined) => void;
};

/** What the /tune panel opens on: a model's values as they were read, and the config and mode they are for. */
export interface TuneOpening {
  config: Config;
  mode: Mode;
  view: TuneView;
}

/** What a slash command can see and change: the session, the transcript, and the parts of the App it drives. */
export interface SlashContext {
  /** The session as it is when the command runs. */
  s: Session;
  /** The command word as typed (`/model`). */
  cmd: string;
  /** The arguments as typed, for free text (`/rename`, custom commands). */
  args: string;
  /** The arguments trimmed, for keyword commands. */
  arg: string;
  /** The trimmed arguments split on whitespace. */
  rest: string[];
  /**
   * Whether quail is working or leaving, or follow-ups wait to start. Asked when it matters: a command can wait (for a
   * shell part, a hook, the model's server), and a turn may have started since it was typed.
   */
  busy: () => boolean;
  /** Whether quail is working or leaving, whatever waits: for a command whose own message waits (prepareSend). */
  isWorking: () => boolean;
  /** The command was picked from the list of actions, not typed in the prompt (Followup.picked). */
  picked?: boolean;
  /** Every command for /help: the built-ins, then the custom ones and skills that don't shadow one. */
  commands: [string, string][];
  /** The conversation on screen now; `s` is the one the command was typed in. */
  current: () => Session;
  notice: Transcript['notice'];
  md: Transcript['md'];
  push: Transcript['push'];
  reset: Transcript['reset'];
  clear: Transcript['clear'];
  /** Wipe the screen in a way Ink knows about, so its next frame repaints everything (see useTerminalChrome). */
  clearScreen: () => void;
  replay: Transcript['replay'];
  setPicker: (p: Picker | null) => void;
  /** Hand the prompt box to /edit, filled with the message to change. */
  setEditing: (e: EditPrompt | null) => void;
  /**
   * Get a message ready as a typed one is (attach what it mentions, check the model can see its images, run the
   * UserPromptSubmit hooks) without sending it: /retry and /edit ask before they cut the conversation. `images` are
   * the ones the message already carried, `imagesGone` how many more it had that are gone. The message has a place
   * among the follow-ups from here until `send` or `giveUp`, so nothing sent meanwhile starts before it.
   */
  prepareSend: (
    text: string,
    opts?: SendAgain,
  ) => Promise<{ send: () => void; giveUp?: () => void } | { refused: string }>;
  /** Open the /model picker: models, Find on Hugging Face, downloads. */
  openModelBrowser: (b: ModelBrowser) => void;
  /** Open the /context panel on where the context goes now. */
  openContext: (b: ContextBreakdown) => void;
  /** Open the /tune panel. */
  openTune: (t: TuneOpening) => void;
  /**
   * Ask before overwriting changes made outside quail (/undo, /rewind), or before quail may do something (/assistant):
   * nothing is done until a choice. One that comes while another is open waits behind it.
   */
  setConflict: (c: ConflictPrompt) => void;
  setConnect: (c: { provider: string }) => void;
  /** Open the settings page (/settings). */
  openSettings: () => void;
  requestExit: () => Promise<void>;
  showLastOutput: () => void;
  toggleAuto: () => void;
  setPlanMode: (on: boolean) => void;
  rerender: () => void;
  /** What quail was doing when the command was typed. */
  phase: Phase;
  setBusy: (busy: boolean) => void;
  /** `words` say how far it is, in place of the phase's own label. */
  setPhase: (phase: Phase, words?: string) => void;
  /** What Esc and ctrl+c abort while busy: a turn's controller, or one a command that is working (/compact) sets. */
  abortRef: RefObject<AbortController | null>;
  drainQueue: () => void;
  enqueue: (f: Followup) => void;
  /**
   * The follow-up in `place` is ready to go as `ready`, or won't be sent: the next one starts, when it can. False when
   * it had been taken back meanwhile (FollowupQueue.settle).
   */
  settle: (place: Followup, ready?: Followup) => boolean;
  runTurn: (text: string, opts?: TurnOptions) => Promise<void>;
  submitMessage: (text: string) => Promise<void>;
  stdout: NodeJS.WriteStream;
  /** Make another session the current one (/resume), telling the caller so it saves that one on the way out. */
  switchSession: (next: Session) => void;
  /** The terminal's 3D viewer window (CommandHost.showViewer); absent outside an interactive conversation. */
  showViewer?: () => Promise<ViewerShown>;
}

/** What the App hands `runSlash`: the context without the parts parsed from the typed line. */
export type SlashHost = Omit<SlashContext, 'cmd' | 'args' | 'arg' | 'rest'>;

/** A built-in slash command. */
export interface SlashCommand {
  name: string;
  /** The line /help shows for it. */
  help: string;
  /** Other names that run it; /help lists only `name`, and a custom command can't take an alias's place. */
  aliases?: string[];
  /** It changes the conversation or files under the agent's feet, so it waits until quail is idle. */
  waitsForIdle?: boolean;
  run: (c: SlashContext) => void | Promise<void>;
}

export { onOff, wantedOn } from '../../interaction/slash/host';
