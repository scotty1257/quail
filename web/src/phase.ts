import type { Block } from '../../src/interaction/blocks';
import type { Reading } from '../../src/interaction/reading';
import { activityPhase, type Draft, draftWords, foldActivity, foldsActivity } from './activity';
import type { EventFrame } from './connection';

/**
 * How long a held busy line waits before it shows, in milliseconds. After an answer's last word the turn usually
 * ends within a few frames, and a line that flashed in that gap was the complaint; a Stop hook or an automatic check
 * that runs after the answer takes seconds and sends nothing while it runs, and must not look idle.
 */
export const BUSY_HOLD_MS = 600;

/** Whether to offer Stop: something runs, and stopping it does something (StatusLine.canStop). */
export const stopWorks = (status: { busy: boolean; canStop?: boolean }): boolean =>
  status.busy && status.canStop !== false;

/** A turn must run longer than this for the egg to hatch: a quick answer ends as it always did. */
export const HATCH_AFTER_MS = 20_000;

/** How far apart two turns' first words are along VERBS: prime to its length, so turns visit every word. */
const TURN_STRIDE = 7;

/**
 * A turn this page watched start live, and when it watched it end: by the engine's clock when its frames carry their
 * times, as the turn's stats are (foldTurnStats), so the hatch and the stats never name two times for one turn. The
 * page's own clock runs late by however far the page is behind the frames, so it is only used without them. Only a
 * turn that started while the page was caught up is one: a replay's turns, and a turn a reconnect cut into, never are.
 */
export interface WatchedTurn {
  turnId: string;
  startedAt: number;
  endedAt?: number;
}

/**
 * The busy line under the transcript (the egg and the turn's bird word). `seed` is where its words start along VERBS
 * (see verbAt in src/art/motion.ts). `held` says it shows only if the turn outlasts BUSY_HOLD_MS: the answer is
 * complete and the turn has not ended, which it usually does at once. `text` is there while the model writes a tool
 * call ("Writing test/due.test.js…"): the line says it, after live thinking's dots, in place of a bird word. `reading`
 * is there while the model reads a long prompt: the line says so, with a bar.
 */
export interface BusyLine {
  seed: number;
  held: boolean;
  text?: string;
  reading?: Reading;
}

/** A finished turn the egg hatches for, and how long it ran. */
export interface HatchDue {
  turnId: string;
  seconds: number;
}

/**
 * Where a conversation stands, as the page shows it. One value, derived from the frames, so the views read it rather
 * than work it out:
 *
 * - `idle`: no turn runs. `hatch` is there when the last turn earns the hatch (see hatchOf).
 * - `owner`: a turn runs and an approval waits for the owner, so quail is not working; no busy line.
 * - `first-token`: a model request is out and nothing has come back yet.
 * - `working`: a turn (or a command that holds the conversation, /compact) runs.
 *
 * `turn` is the turn the page watched start, in every phase. `busyLine` is missing when nothing else on the page
 * needs it: see busyLineOf.
 */
export type Phase =
  | { kind: 'idle'; turn?: WatchedTurn; hatch?: HatchDue }
  | { kind: 'owner'; turn?: WatchedTurn }
  | { kind: 'first-token'; turn?: WatchedTurn; busyLine?: BusyLine }
  | { kind: 'working'; turn?: WatchedTurn; busyLine?: BusyLine };

/** What a conversation's phase is worked out from: its state after a frame, and the turn the page watched. */
export interface PhaseInput {
  sessionId: string;
  /** A turn is running, or a command that holds the conversation (the status line's `busy`). */
  busy: boolean;
  mode: string;
  /** A model request is out and none of its output has come back (the store's `awaiting`). */
  awaiting: boolean;
  /** The page has caught up with the conversation's replay, so what it sees now is live. */
  caughtUp: boolean;
  blocks: Block[];
  /** The tool call the model is writing now (the store's `draft`). */
  draft?: Draft;
  /** How far the model has read the request that is out (the store's `reading`). */
  reading?: Reading;
  /** How the last turn ended, from its turn.ended; undefined once the next starts. */
  ended?: { turnId: string; outcome: string };
  turn?: WatchedTurn;
}

/** The conversation's phase. Pure: the clock is read where the turn is watched (watchTurn), never here. */
export function phaseOf(i: PhaseInput): Phase {
  // Until the page has caught up, what it sees is a replay: no turn in it is one the page watched run.
  const turn = i.caughtUp ? i.turn : undefined;
  const watched = turn ? { turn } : {};
  if (!i.busy) {
    const hatch = hatchOf(turn, i.ended, i.blocks);
    return { kind: 'idle', ...watched, ...(hatch ? { hatch } : {}) };
  }
  if (i.blocks.some((b) => b.kind === 'approval' && b.answer === undefined)) return { kind: 'owner', ...watched };
  const line = busyLineOf(i);
  return { kind: i.awaiting ? 'first-token' : 'working', ...watched, ...(line ? { busyLine: line } : {}) };
}

/**
 * The turn the page is watching after one frame, at the frame's own time, or `now` by the page's clock without one.
 * A turn.started begins one and clears the last; the turn.ended of that turn says when it ended. A command that holds an idle conversation (/compact) is
 * not a turn, but it does put the last turn's hatch out of date, so it clears it. A rebuilt transcript has no turn the
 * page watched. The caller drops the result while the page is catching up (see phaseOf).
 */
export function watchTurn(
  turn: WatchedTurn | undefined,
  o: { busy: boolean; frame: EventFrame; now: number },
): WatchedTurn | undefined {
  const c = o.frame.controller;
  const at = o.frame.at ?? o.now;
  switch (c?.kind) {
    case 'turn.started':
      return { turnId: c.turnId, startedAt: at };
    case 'turn.ended':
      return turn && turn.turnId === c.turnId && turn.endedAt === undefined ? { ...turn, endedAt: at } : turn;
    case 'transcript.reset':
      return undefined;
    case 'status.changed':
      return c.busy === true && !o.busy ? undefined : turn;
    default:
      return turn;
  }
}

/**
 * Whether the last turn hatches the egg: the page watched it start and end, it ended `done` after more than
 * HATCH_AFTER_MS, ran at least one tool (a long turn that only thought isn't a task), and ends on an answer that has
 * stopped streaming. A turn that failed, was stopped or ended on an approval nobody answered has no answer to end on.
 */
function hatchOf(
  turn: WatchedTurn | undefined,
  ended: PhaseInput['ended'],
  blocks: readonly Block[],
): HatchDue | undefined {
  if (turn?.endedAt === undefined || ended?.turnId !== turn.turnId || ended.outcome !== 'done') return undefined;
  const ms = turn.endedAt - turn.startedAt;
  if (ms <= HATCH_AFTER_MS) return undefined;
  if (!blocks.some((b) => b.kind === 'tool' && b.turnId === turn.turnId)) return undefined;
  const last = lastSaid(blocks);
  if (last?.kind !== 'assistant' || last.text.trim() === '' || last.streaming) return undefined;
  return { turnId: turn.turnId, seconds: ms / 1000 };
}

/** The newest block of the turn itself: a slash command can print its output while the turn runs, or after it. */
const lastSaid = (blocks: readonly Block[]): Block | undefined => blocks.findLast((b) => b.kind !== 'output');

/**
 * The busy line while a turn runs and no approval waits, or undefined when it hides.
 *
 * Shown while nothing else on the page says quail is working: it waits for the first token, thinks, or runs a tool;
 * and again when the turn goes on after some words (the reply called tools, or a new model request went out).
 *
 * Hidden while the last block is an answer receiving text, because the words arriving already say quail is working
 * and the gradient beside them only distracts; and while a folded turn's activity line is running, which already
 * pulses and names the step: exactly one line moves. Between steps that line runs only at the end of the turn: with
 * other rows after it (a card, a notice, a command's output) it can be off the screen, so this one moves instead.
 *
 * While the model writes a tool call the words before it have stopped, though nothing has closed them yet: the line
 * shows, naming the call.
 *
 * Held once the answer is complete and the turn has not ended: the line shows only if that lasts BUSY_HOLD_MS.
 */
function busyLineOf(i: PhaseInput): BusyLine | undefined {
  if (foldsActivity(i.mode) && hasRunningActivity(i.blocks)) return undefined;
  const seed = busySeed(i.sessionId, i.blocks.filter((b) => b.kind === 'user').length);
  if (i.draft) return { seed, held: false, text: draftWords(i.draft) };
  if (i.awaiting) return { seed, held: false, ...(i.reading ? { reading: i.reading } : {}) };
  const last = lastSaid(i.blocks);
  if (last?.kind !== 'assistant' || last.text.trim() === '') return { seed, held: false };
  if (last.streaming) return undefined;
  return { seed, held: last.toolCalls.length === 0 };
}

/** Whether a running turn's folded transcript has a running activity line, which is animated. */
const hasRunningActivity = (blocks: Block[]): boolean =>
  foldActivity(blocks, true).some((row) => row.kind === 'activity' && activityPhase(row, true) === 'running');

/**
 * Where a turn's busy words start along VERBS: a hash of the conversation, so conversations start on different words,
 * stepped on by the turn, so each turn starts on another. The same conversation and turn always give the same seed,
 * so a redraw keeps the word. The terminal picks at random.
 */
function busySeed(sessionId: string, turn: number): number {
  let hash = 2166136261;
  for (let i = 0; i < sessionId.length; i++) hash = Math.imul(hash ^ sessionId.charCodeAt(i), 16777619);
  return (hash >>> 0) + turn * TURN_STRIDE;
}

/**
 * Names one conversation's turn. Turn ids count up from t1 in every conversation, so a bare id from one would be taken
 * for the same turn in another: what the page has already hatched, and a hatch's React key, use this.
 */
export const hatchKey = (session: string, turnId: string): string => `${session}:${turnId}`;

/** What the page had seen of a conversation's turns when it began showing it. See hatchOnScreen. */
export interface Shown {
  sessionId: string;
  /** The hatchKey of the turn the page watched then, if any. */
  seen?: string;
}

/**
 * Whether the page shows the hatch now, and what it has seen. The hatch follows only a turn the page watched run while
 * it showed the conversation: a turn already under way or over when the page began showing it (opening it, or
 * switching to it) is taken as hatched, and so is one whose hatch the page already showed (`dropped`). Pure, so the
 * same inputs give the same answer, and a render that runs twice changes nothing.
 */
export function hatchOnScreen(o: {
  sessionId: string;
  phase: Phase | undefined;
  shown: Shown | undefined;
  dropped: string | undefined;
}): { hatch?: HatchDue & { key: string }; shown: Shown } {
  const watched = o.phase?.turn ? hatchKey(o.sessionId, o.phase.turn.turnId) : undefined;
  const shown = o.shown?.sessionId === o.sessionId ? o.shown : { sessionId: o.sessionId, seen: watched };
  const due = o.phase?.kind === 'idle' ? o.phase.hatch : undefined;
  if (!due) return { shown };
  const key = hatchKey(o.sessionId, due.turnId);
  return key === shown.seen || key === o.dropped ? { shown } : { hatch: { ...due, key }, shown };
}
