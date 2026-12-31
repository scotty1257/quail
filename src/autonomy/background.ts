import type { EffectDraft } from './effect';
import type { DataKind, Label } from './label';

export type Purpose = 'initiative' | 'mission' | 'research' | 'demonstration' | 'tidy' | 'draft';

/** One piece of a background session's first message. */
export interface Piece {
  /** Made by code: "A mail from ana@example.com, 27 December 14:02". Still shown when the text is left out. */
  heading: string;
  text: string;
  label: Label;
}

export interface LeftOut {
  kind: DataKind;
  count: number;
}

/** One run, as its runner describes it. */
export interface BackgroundRun {
  id: string;
  purpose: Purpose;
  /** The job behind it; none for a demonstration, which the owner starts. */
  job?: number;
  ref: string;
  /** What its effects are keyed by (EffectSource.cause). */
  cause: string;
  mission?: string;
  /** Which model: models.assistant (the default), or the chat's own. */
  model?: 'assistant' | 'chat';
  /** The owner pressed something and waits: no quiet time first. On this Mac's model still one at a time. */
  asked?: true;
  /** Where it works: a mission's own folder in ~/Quail. Absent: the home folder. */
  folder?: string;
  pieces: readonly Piece[];
  /** What the owner wrote or approved for it, whose addresses it may open: a mission's goal. */
  ownWords: string;
  /**
   * The feature's own limits on what this run may propose, asked by the tool runner just before Actions.propose. It can
   * refuse or make the effect ask; it can't allow anything.
   */
  check?(d: EffectDraft): { refuse: string } | { ask: string } | undefined;
}

/** What a mission's step came to, in words code can read. finish() of every other purpose has none. */
export interface Finished {
  outcome: 'done' | 'more' | 'waiting' | 'blocked';
  /** The missions feature's own list of reasons (`Blocked` in src/missions/types.ts). */
  why?: string;
  picks: readonly string[];
}

/** How a run ended, as its runner gets it. */
export interface RunEnd {
  state: 'done' | 'failed' | 'stopped';
  /** What it told finish(), or its last answer. */
  said: string;
  finished?: Finished;
  /**
   * finish() was called. Without it a run that is `done` only stopped with words of its own, which say nothing code can
   * stand behind: a small model may have meant to tell something.
   */
  calledFinish?: true;
  label: Label;
  leftOut: readonly LeftOut[];
  /** The effects it proposed, by id. */
  effects: readonly number[];
  /** Calls that were not added because too many cards wait. Without it such a run looks as if it had done its work. */
  turnedAway: number;
  usd: number;
  problem?: string;
  /** No model could be reached. It says nothing about the work, so it doesn't count as a try. */
  outage?: true;
}

export type DraftIntent = 'yes' | 'no' | 'thanks' | 'ask_for_time' | 'offer_times' | 'received' | 'follow_up';

/** What a background session is made with, and what its own tools get as ToolContext.background. */
export interface BackgroundHost {
  readonly run: BackgroundRun;
  /** The highest inbox id when the run began: where a wait made in it starts to look (NewWait.since). */
  readonly since: number;
  /** finish() was called: the run ends after this step. */
  finish(said: string, as?: Finished): void;
  /** Runs a `draft` session and keeps its text. runBackground gives it, since a tool can't import src/background. */
  draft(o: {
    thread: string;
    intent: DraftIntent;
    when?: readonly string[];
    /** The caller's free text and the caller's label, which the draft then has too. */
    note?: { text: string; label: Label };
  }): Promise<{ id: number; text: string; label: Label } | { problem: string }>;
  /** Reads pages with a request of its own and gives back findings, never a page. Purpose `research` alone has it. */
  read?(o: { urls: readonly string[]; question: string }): Promise<Piece[] | { problem: string }>;
}
