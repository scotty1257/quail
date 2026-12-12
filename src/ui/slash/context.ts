import type { Session } from '../../agent/session';
import type { SelectItem } from '../components';
import type { ConflictPrompt } from '../conflict';
import type { Followup } from '../followups';
import type { ModelBrowser } from '../modelbrowser';
import type { Transcript } from '../transcript';
import type { Phase, TurnOptions } from '../turn';

/** A list to choose from, shown in place of the input until something is picked or esc cancels. */
export type Picker = { title: string; items: SelectItem<string>[]; onSelect: (v: string) => void };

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
  busy: boolean;
  /** Every command for /help: the built-ins, then the custom ones and skills that don't shadow one. */
  commands: [string, string][];
  notice: Transcript['notice'];
  md: Transcript['md'];
  push: Transcript['push'];
  reset: Transcript['reset'];
  clear: Transcript['clear'];
  /** Wipe the screen in a way Ink knows about, so its next frame repaints everything (see useTerminalChrome). */
  clearScreen: () => void;
  replay: Transcript['replay'];
  setPicker: (p: Picker | null) => void;
  /** Open the /model picker: models, Find on Hugging Face, downloads. */
  openModelBrowser: (b: ModelBrowser) => void;
  /** Ask before overwriting changes made outside quail (/undo, /rewind); nothing is written until a choice. */
  setConflict: (c: ConflictPrompt | null) => void;
  setConnect: (c: { provider: string }) => void;
  /** Open the settings page (/settings). */
  openSettings: () => void;
  requestExit: () => Promise<void>;
  showLastOutput: () => void;
  toggleAuto: () => void;
  setPlanMode: (on: boolean) => void;
  rerender: () => void;
  setBusy: (busy: boolean) => void;
  setPhase: (phase: Phase) => void;
  drainQueue: () => void;
  enqueue: (f: Followup) => void;
  runTurn: (text: string, opts?: TurnOptions) => Promise<void>;
  submitMessage: (text: string) => Promise<void>;
  stdout: NodeJS.WriteStream;
  /** Make another session the current one (/resume), telling the caller so it saves that one on the way out. */
  switchSession: (next: Session) => void;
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
