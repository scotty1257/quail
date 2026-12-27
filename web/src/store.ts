import type { ViewerState } from '../../src/engine/protocol/results';
import {
  type Block,
  type ControllerLine,
  EMPTY_TRANSCRIPT,
  isReplayedTurn,
  type Frame as ReplayFrame,
  type TranscriptState,
} from '../../src/interaction/blocks';
import { cardPlacement } from '../../src/interaction/card';
import type { Reading } from '../../src/interaction/reading';
import { reduce } from '../../src/interaction/reduce';
import { EMPTY_TURN_STATS_STATE, foldTurnStats, type TurnStatsState } from '../../src/interaction/turnstats';
import type { MockupSummary } from '../../src/mockup/limits';
import type { Scene } from '../../src/model3d/scene';
import type { Draft } from './activity';
import {
  type Connection,
  type EventFrame,
  MAX_ATTACH_DROPS,
  type MethodParams,
  type RequestError,
  untilAnswered,
} from './connection';
import { oncePerFrame } from './frames';
import { keepSame, sameFields } from './keep';
import { type Phase, phaseOf, type WatchedTurn, watchTurn } from './phase';
import { isMode, type Mode } from './pickers';
import { cutSentImages, forgetSentImages, resetSentImages } from './sent';
import { moveDeleted } from './unsent';

type Controller = NonNullable<EventFrame['controller']>;
export type PendingDecision = Extract<Controller, { kind: 'approval.requested' }>;
export type PromptRequest = Extract<Controller, { kind: 'prompt.requested' }>;

/** A thinking level, as the protocol names it. The page may not import src/llm, so the type comes from the frame. */
export type ThinkLevel = NonNullable<Extract<Controller, { kind: 'status.changed' }>['thinkLevels']>[number];

/** The status line: what the terminal shows under the input. */
export interface StatusLine {
  mode: Mode;
  model: string;
  auto: boolean;
  planMode: boolean;
  think?: boolean | 'low' | 'medium' | 'high';
  /** The thinking levels the model takes, in scale order (1.9); a menu offers these and no others. */
  thinkLevels?: ThinkLevel[];
  title?: string | null;
  /** A turn is running, or a command that holds the conversation (/compact). */
  busy: boolean;
  /** False while Stop would end nothing (1.25): files are going back. Left out, Stop ends what runs. */
  canStop?: boolean;
  /**
   * Tokens the conversation holds, as the engine counts them: what the server measured for the last prompt and its
   * reply, from the open and attach replies and status frames only. A `request` event's size is an estimate made
   * before the server counted anything, and is never taken for this.
   */
  contextUsed?: number;
  /** The context window of the conversation's model, when the engine can state one. */
  contextLimit?: number;
  /** The count past which the engine compacts before the next request. */
  contextCompactAt?: number;
  /** The conversation's folder, which a notification names by its last part. */
  cwd?: string;
}

/** One conversation as the page shows it. Immutable: applyFrame returns a new state, or the same one for a repeat. */
export interface ConversationState {
  transcript: TranscriptState;
  /**
   * The command that is being prepared, as the message it will be: its line stands under the transcript (shownBlocks)
   * until its turn brings the message it wrote, or it ended without one.
   */
  preparing?: Block;
  /**
   * How each turn performed (tok/s, time to first token, prefill, requests), folded from the same frames as the
   * transcript (src/interaction/turnstats.ts), so the line under a finished answer says what the terminal's does. A
   * reconnect that replays the hub's buffered frames brings it back; a conversation rebuilt from its saved messages
   * (a reset, a resume: interaction/replay.ts) has no request stats, so its older turns have no line.
   */
  stats: TurnStatsState;
  /** The model each finished turn that made a request used, by turn id: the status line's model when it ended. */
  turnModels: Readonly<Record<string, string>>;
  status: StatusLine;
  /** Approvals waiting for an answer, oldest first. */
  pending: PendingDecision[];
  /** The questions slash commands wait on (pick or confirm), oldest first: two devices can each ask one. */
  prompts: PromptRequest[];
  /** Messages waiting to run after the current turn. */
  queue: string[];
  /** The id of each message in `queue`, in its order; none from an engine that gives no ids. */
  queueIds: readonly string[];
  /** The places in `queue` of those that wait for the owner to send one, whatever turn ends. */
  queueForOwner: readonly number[];
  /** The place in `queue` of the message sent into the running turn, which goes in after its next step. */
  queueNext?: number;
  /** How many images each message in `queue` has, in its order; none when no message has any. */
  queueImages: readonly number[];
  /** The newest tool result in full, which /output shows. */
  lastOutput?: { name: string; label: string; text: string };
  /**
   * What each tool call with a card in its row printed (a search's matches, a compiler's problems), by its block's id,
   * so the opened row can show the text its card stands in for. Only those: an answer's card shows no output, and
   * keeping what every tool printed would hold a long conversation twice. A replay leaves the output out, so a reopened
   * conversation has none until its next call. The oldest go first (trimOutputs).
   */
  cardOutputs: Readonly<Record<string, string>>;
  /**
   * A model request has gone out and none of its output has come back: the wait for the first token. The busy line
   * shows through it, whatever the transcript ends with.
   */
  awaiting: boolean;
  /**
   * The tool call the model is writing now, from tool_draft: its words have stopped and nothing else says what quail
   * is doing. Gone once the reply or anything after it arrives.
   */
  draft?: Draft;
  /**
   * How far the model has read the request that is out, once that takes long enough to say (the engine decides). Gone
   * with the first token, or whatever comes in its place.
   */
  reading?: Reading;
  /** The id of the turn that runs now, for a Stop to name (stop.ts); undefined when none does, or only a command. */
  running?: string;
  /** Names what holds the conversation while no turn runs: a command, or a message got ready to be sent again. */
  holding?: string;
  /** The `holding` that the running turn began as, if it did: a Stop pressed for that is for this turn. */
  prepared?: string;
  /** The engine generation that numbers the turns, from the last open or attach reply. */
  generation?: string;
  /**
   * How the last turn ended, from its turn.ended; cleared when the next turn starts. `goesOn` when it ended for a
   * message sent into it, whose turn carries the work on: quail has not finished.
   */
  ended?: { turnId: string; outcome: 'done' | 'interrupted' | 'error'; goesOn?: true };
  /**
   * Where the conversation stands (web/src/phase.ts): idle, working, waiting for the first token or on the owner, with
   * the busy line, the hatch and the times of the turn this page watched run. Derived from the rest after every
   * change, so the views read it and never work it out themselves.
   */
  phase: Phase;
  /** The last seq folded. */
  lastSeq: number;
  /**
   * The page has caught up with the conversation: the replay or rebuild it was last sent has all arrived (see
   * Conversations.fence), so what arrives now arrives live and may move into place. False until then.
   */
  caughtUp: boolean;
  /**
   * The 3D viewer's scene and the id of the mesh it is drawn over, both null with no part open (or one a deny rule
   * keeps from clients); undefined until the engine said. From viewer.scene, which is never replayed, and from the
   * open and attach replies, which carry the current one.
   */
  viewer?: ViewerState;
  /**
   * The conversation's mockups as names, letters, widths and picks (never a page); undefined until the engine said.
   * From mockups.changed, which is never replayed, and from the open and attach replies, which carry the current one.
   */
  mockups?: MockupSummary;
}

export function emptyConversation(status?: Partial<StatusLine>): ConversationState {
  return {
    transcript: EMPTY_TRANSCRIPT,
    stats: EMPTY_TURN_STATS_STATE,
    turnModels: {},
    status: { mode: 'chat', model: '', auto: false, planMode: false, busy: false, ...status },
    pending: [],
    prompts: [],
    queue: [],
    queueIds: [],
    queueForOwner: [],
    queueImages: [],
    cardOutputs: {},
    awaiting: false,
    phase: { kind: 'idle' },
    lastSeq: 0,
    caughtUp: false,
  };
}

/**
 * Folds one event frame into a conversation, arriving at `now` by the page's clock (which times the turns the page
 * watches run: see watchTurn). The transcript goes through the shared reducer (src/interaction/reduce.ts), which only
 * this page runs: the Mac app's Swift reducer is a port of it, held to the same golden transcripts, and the terminal
 * draws its own rows. The rest (approvals, prompts, the queue, the status line, the phase) is what only a live client
 * needs. A frame at or below lastSeq is a repeat after a reconnect and changes nothing. The first frame of an empty
 * conversation sets where its numbering starts, because a replay after a reset begins partway through the hub's
 * sequence.
 */
export function applyFrame(s: ConversationState, f: EventFrame, now: number): ConversationState {
  if (f.seq <= s.lastSeq) return s;
  const turn = s.caughtUp ? watchTurn(s.phase.turn, { busy: s.status.busy, frame: f, now }) : undefined;
  return phased(foldFrame(s, f), f.sessionId, turn);
}

/**
 * The state with its phase worked out again from the rest (see phaseOf), after a change that is not a frame but
 * changes what the phase reads: an attach reply's status, falling behind or catching up.
 */
export function withPhase(s: ConversationState, sessionId: string): ConversationState {
  return phased(s, sessionId, s.phase.turn);
}

/** The state with its phase worked out from the rest, `turn` being the turn the page watches. */
function phased(s: ConversationState, sessionId: string, turn: WatchedTurn | undefined): ConversationState {
  const phase = phaseOf({
    sessionId,
    busy: s.status.busy,
    mode: s.status.mode,
    awaiting: s.awaiting,
    caughtUp: s.caughtUp,
    blocks: shownBlocks(s),
    draft: s.draft,
    reading: s.reading,
    ended: s.ended,
    turn,
  });
  return { ...s, phase };
}

/** Whether a block is the one before with more of what it streams: words after the first, or a running call's progress. */
function onlyGrew(a: Block, b: Block): boolean {
  if (a === b) return true;
  if (a.id !== b.id) return false;
  if (a.kind === 'tool') return b.kind === 'tool' && a.state === b.state;
  if (a.kind !== 'assistant' && a.kind !== 'thinking') return false;
  return a.kind === b.kind && a.streaming && b.streaming && (a.text.trim() === '') === (b.text.trim() === '');
}

/**
 * `prev` while `next` differs from it only by what streams into blocks it already has, else `next`. The page around the
 * transcript draws from this: the composer, the top bar and the panes show nothing of a streaming answer's words, and
 * drawing them again for each one cost more than the word did.
 */
export function steadyState(
  prev: ConversationState | undefined,
  next: ConversationState | undefined,
): ConversationState | undefined {
  if (!prev || !next || prev === next) return next;
  const { transcript: before, phase, lastSeq: _was, ...around } = prev;
  const { transcript, phase: nextPhase, lastSeq: _is, ...nextAround } = next;
  const { blocks } = transcript;
  const steady =
    blocks.length === before.blocks.length &&
    blocks.every((b, i) => onlyGrew(before.blocks[i], b)) &&
    keepSame(phase, nextPhase) === phase &&
    sameFields(around, nextAround);
  return steady ? prev : next;
}

/** The blocks shown for each command being prepared, so the same transcript gives the same list. */
const withPreparing = new WeakMap<Block, { blocks: Block[]; shown: Block[] }>();

/** The conversation as the page shows it: the transcript, then the command being prepared, if one is. */
export function shownBlocks(s: ConversationState): Block[] {
  const { blocks } = s.transcript;
  if (!s.preparing) return blocks;
  const last = withPreparing.get(s.preparing);
  if (last?.blocks === blocks) return last.shown;
  const shown = [...blocks, s.preparing];
  withPreparing.set(s.preparing, { blocks, shown });
  return shown;
}

/** The command being prepared after a frame: a status frame that says quail is busy names it or ends it. */
function preparingAfter(s: ConversationState, f: EventFrame): Block | undefined {
  const c = f.controller;
  if (c?.kind === 'turn.started') return undefined;
  if (c?.kind !== 'status.changed' || typeof c.busy !== 'boolean') return s.preparing;
  if (!c.busy || typeof c.command !== 'string') return undefined;
  const id = `preparing-${f.seq}`;
  return { id, kind: 'user', turnId: id, text: c.command, ...(f.at === undefined ? {} : { at: f.at }) };
}

/**
 * What holds the conversation after a frame, if no turn does. A hold begins with a status frame that says busy. The
 * earlier turns that a retry or an edit has drawn again, before its message starts, don't end it.
 */
function holdingAfter(s: ConversationState, f: EventFrame): string | undefined {
  const c = f.controller;
  if (c?.kind === 'turn.started') return isReplayedTurn(c.turnId) ? s.holding : undefined;
  if (c?.kind !== 'status.changed' || typeof c.busy !== 'boolean') return s.holding;
  return c.busy && runningAfter(s, f) === undefined ? `holding-${f.seq}` : undefined;
}

/**
 * What the running turn began as, after a frame. A hold that ends without a turn says that quail is idle first, so a
 * turn that starts without that is the hold's own message.
 */
function preparedAfter(s: ConversationState, f: EventFrame): string | undefined {
  if (f.controller?.kind === 'turn.started') return s.holding;
  return f.controller?.kind === 'turn.ended' ? undefined : s.prepared;
}

/** Everything a frame changes but the phase. */
function foldFrame(s: ConversationState, f: EventFrame): ConversationState {
  const base = s.lastSeq === 0 ? { ...s.transcript, lastSeq: f.seq - 1 } : s.transcript;
  // The frame's time goes with it, so a message can show when it was said.
  const stamp = { seq: f.seq, ...(f.at === undefined ? {} : { at: f.at }) };
  const line = (f.event ? { ...stamp, event: f.event } : { ...stamp, controller: f.controller }) as ReplayFrame;
  const next: ConversationState = {
    ...s,
    transcript: reduce(base, line),
    stats: foldTurnStats(s.stats, f),
    awaiting: awaitingAfter(s, f),
    draft: draftAfter(s, f),
    reading: readingAfter(s, f),
    running: runningAfter(s, f),
    preparing: preparingAfter(s, f),
    holding: holdingAfter(s, f),
    prepared: preparedAfter(s, f),
    lastSeq: f.seq,
  };
  if (f.event?.type === 'tool_end') {
    const { id, name, label, result } = f.event;
    return {
      ...next,
      lastOutput: { name, label, text: result.output },
      cardOutputs: withCardOutput(next, id, result.output),
    };
  }
  if (f.event?.type === 'mode') {
    return { ...next, status: { ...next.status, auto: f.event.auto, planMode: f.event.planMode } };
  }
  return f.controller ? applyController(next, f.controller) : next;
}

/** The kept outputs after a call has ended with `output`, once the transcript says whether its row has a card. */
function withCardOutput(s: ConversationState, callId: string, output: string): ConversationState['cardOutputs'] {
  // The last block of that id, as the reducer finds it: a model can use an id again in a later turn.
  const block = s.transcript.blocks.findLast((b) => b.kind === 'tool' && b.callId === callId);
  if (output === '' || block?.kind !== 'tool' || !block.card) return s.cardOutputs;
  if (cardPlacement(block.card, block.name) !== 'detail') return s.cardOutputs;
  // Taken out first: a key set again keeps its old place, and the oldest are the first to go.
  const { [block.id]: _, ...others } = s.cardOutputs;
  return trimOutputs({ ...others, [block.id]: output });
}

/** The most characters of output a conversation keeps for its cards; past it the oldest rows lose Show output. */
export const MAX_CARD_OUTPUT_CHARS = 2_000_000;

/** The outputs within their limit: the oldest go first, and the newest always stays. */
export function trimOutputs(outputs: ConversationState['cardOutputs']): ConversationState['cardOutputs'] {
  const kept = Object.entries(outputs);
  let total = kept.reduce((sum, [, output]) => sum + output.length, 0);
  let drop = 0;
  while (total > MAX_CARD_OUTPUT_CHARS && drop < kept.length - 1) total -= kept[drop++][1].length;
  return drop > 0 ? Object.fromEntries(kept.slice(drop)) : outputs;
}

/**
 * Whether quail is working on a conversation, as the sidebar logo's nodding topknot shows it: a turn (or a command
 * that holds the conversation) is running and no approval waits on the owner. While one waits, the turn is stopped on
 * the owner, not on quail.
 */
export function isWorking(state: ConversationState | undefined): boolean {
  return state?.status.busy === true && state.pending.length === 0;
}

/** The frames that mean a model request produced something, or will not: they end the wait for the first token. */
const ANSWERS_A_REQUEST = new Set(['thinking', 'text', 'assistant', 'tool_start', 'tool_draft', 'notice']);
const ENDS_A_TURN = new Set(['turn.ended', 'transcript.reset']);

/**
 * Whether the page is waiting for a model request's first token after this frame. A `request` starts the wait and
 * what the model sends back ends it, as does the end of the turn. A `reading` says that one is out: a page sent a
 * rebuilt conversation in the middle of a turn gets no `request` for it (host.ts replayForReset). Anything else (the
 * queue changed, the status line, a mode switch) says nothing about the request, so the wait goes on through it.
 */
function awaitingAfter(s: ConversationState, f: EventFrame): boolean {
  if (f.event?.type === 'request' || f.event?.type === 'reading') return true;
  if (f.event && ANSWERS_A_REQUEST.has(f.event.type)) return false;
  if (f.controller && ENDS_A_TURN.has(f.controller.kind)) return false;
  return s.awaiting;
}

/**
 * The tool call the model is writing after this frame. A tool_draft names one; what a request sends or does next ends
 * it, as do a new request and the end of the turn. Anything else (the queue, the status line) leaves it.
 */
function draftAfter(s: ConversationState, f: EventFrame): Draft | undefined {
  if (f.event?.type === 'tool_draft') return { name: f.event.name, label: f.event.label };
  if (f.event && (f.event.type === 'request' || ANSWERS_A_REQUEST.has(f.event.type))) return undefined;
  if (f.controller && ENDS_A_TURN.has(f.controller.kind)) return undefined;
  return s.draft;
}

/** How far the model has read after this frame: until its first token, the next request or the end of the turn. */
function readingAfter(s: ConversationState, f: EventFrame): Reading | undefined {
  if (f.event?.type === 'reading') return { processed: f.event.processed, total: f.event.total };
  return f.event?.type === 'request' || !awaitingAfter(s, f) ? undefined : s.reading;
}

/**
 * The running turn's id after this frame. A status that says a turn runs names it too, as a page that is sent a rebuilt
 * conversation in the middle of a turn gets no turn.started for it (host.ts replayForReset).
 */
function runningAfter(s: ConversationState, f: EventFrame): string | undefined {
  const c = f.controller;
  if (c?.kind === 'turn.started') return c.turnId;
  if (c?.kind === 'turn.ended') return undefined;
  if (c?.kind === 'status.changed' && c.busy !== undefined) return c.busy ? (f.turnId ?? s.running) : undefined;
  return s.running;
}

/** The frames that stream, many a second: the page draws what they changed once per frame (see Conversations.set). */
const STREAMS = new Set(['text', 'thinking', 'tool_progress']);

function applyController(s: ConversationState, c: Controller): ConversationState {
  switch (c.kind) {
    case 'turn.started':
      return { ...s, status: { ...s.status, ...busyFrom({ busy: true }) }, ended: undefined };
    case 'turn.ended':
      return {
        ...s,
        status: { ...s.status, busy: false },
        pending: [],
        ended: { turnId: c.turnId, outcome: c.outcome, ...(c.goesOn ? { goesOn: true } : {}) },
        // Only a turn that made a request has a line to lead with its model.
        turnModels:
          s.status.model && s.stats.turns[c.turnId]?.requests.length
            ? { ...s.turnModels, [c.turnId]: s.status.model }
            : s.turnModels,
      };
    case 'transcript.reset':
      // A rebuild replays its tool results after this; after /clear there are none for /output to show.
      return { ...s, turnModels: {}, cardOutputs: {}, lastOutput: undefined };
    case 'approval.requested':
      return { ...s, pending: [...s.pending.filter((p) => p.decisionId !== c.decisionId), c] };
    case 'approval.answered':
    case 'approval.expired':
      return { ...s, pending: s.pending.filter((p) => p.decisionId !== c.decisionId) };
    case 'prompt.requested':
      return { ...s, prompts: [...s.prompts.filter((p) => p.promptId !== c.promptId), c] };
    case 'prompt.closed':
      return { ...s, prompts: s.prompts.filter((p) => p.promptId !== c.promptId) };
    case 'queue.updated':
      return {
        ...s,
        queue: c.items,
        queueIds: c.ids ?? [],
        queueForOwner: c.forOwner ?? [],
        queueNext: c.next,
        queueImages: c.images ?? [],
      };
    case 'status.changed': {
      // A mode the page cannot name keeps the one it had, as the open and attach replies do (statusFrom).
      const mode = isMode(c.mode) ? c.mode : s.status.mode;
      // The window belongs to the model the frame names: one it leaves out is unknown, not the last model's.
      // The same goes for the levels: a frame that lists none must not leave the last model's menu.
      const { contextLimit: _limit, contextCompactAt: _compactAt, thinkLevels: _levels, ...kept } = s.status;
      return {
        ...s,
        status: {
          ...kept,
          mode,
          auto: c.auto,
          planMode: c.planMode,
          model: c.model,
          think: c.think,
          ...thinkLevelsFrom(c),
          ...(typeof c.title === 'string' ? { title: c.title } : {}),
          ...contextFrom(c),
          // A command that holds the conversation (/compact) says when it starts and ends; other frames leave it.
          ...busyFrom(c),
        },
      };
    }
    case 'viewer.scene':
      return { ...s, viewer: { scene: c.scene, meshId: c.meshId } };
    case 'mockups.changed':
      return { ...s, mockups: c.mockups };
    default:
      return s;
  }
}

/**
 * A reply's `viewer: { scene, meshId }`; undefined when missing or not that shape. The engine checked the scene against
 * its schema before it sent it, as it does for viewer.scene events, so the page doesn't parse it again (and so bundles
 * no zod, whose eval probe the page's policy would refuse).
 */
function viewerFrom(result: Record<string, unknown>): { viewer?: ViewerState } {
  const v = result.viewer as { scene?: unknown; meshId?: unknown } | undefined;
  if (!v || typeof v !== 'object') return {};
  const sceneOk = v.scene === null || (typeof v.scene === 'object' && v.scene !== undefined);
  const meshOk = v.meshId === null || typeof v.meshId === 'string';
  if (!sceneOk || !meshOk) return {};
  return { viewer: { scene: v.scene as Scene | null, meshId: v.meshId as string | null } };
}

/**
 * A reply's `mockups` summary; nothing when missing or not that shape. The engine built it from its checked store, as
 * it does for mockups.changed, so only its outline is checked here (no zod in the page, as for viewerFrom).
 */
function mockupsFrom(result: Record<string, unknown>): { mockups?: MockupSummary } {
  const m = result.mockups as { sets?: unknown; open?: unknown } | undefined;
  if (!m || typeof m !== 'object' || !Array.isArray(m.sets)) return {};
  if (m.open !== null && typeof m.open !== 'object') return {};
  return { mockups: m as MockupSummary };
}

/**
 * The context figures in a reply or a status frame, each kept only when it is a whole number in range: a count from
 * zero, a window and a compaction point above it. Anything else is left out, as if the engine had not sent it.
 */
function contextFrom(
  from: Record<string, unknown>,
): Pick<StatusLine, 'contextUsed' | 'contextLimit' | 'contextCompactAt'> {
  const whole = (key: string, least: number) => {
    const v = from[key];
    return typeof v === 'number' && Number.isSafeInteger(v) && v >= least ? { [key]: v } : {};
  };
  return { ...whole('contextUsed', 0), ...whole('contextLimit', 1), ...whole('contextCompactAt', 1) };
}

const THINK_LEVELS: readonly string[] = ['off', 'low', 'medium', 'high'];

/** The levels a frame lists, or none when it lists anything but known levels: a menu never draws a level it can't name. */
function thinkLevelsFrom(from: Record<string, unknown>): Pick<StatusLine, 'thinkLevels'> {
  const pick = <T>(key: string, ok: (v: unknown) => boolean) => (ok(from[key]) ? { [key]: from[key] as T } : {});
  return pick<ThinkLevel[]>('thinkLevels', (v) => Array.isArray(v) && v.every((l) => THINK_LEVELS.includes(l)));
}

/** A level a reply names, as status.changed's schema takes it: a switch or one of the named levels. */
const isThink = (v: unknown): boolean => typeof v === 'boolean' || v === 'low' || v === 'medium' || v === 'high';

/** `busy`, and whether Stop ends what runs: each frame or reply that names the first settles the second anew. */
function busyFrom(said: { busy?: unknown; canStop?: unknown }): Partial<StatusLine> {
  if (typeof said.busy !== 'boolean') return {};
  return { busy: said.busy, canStop: said.canStop === false ? false : undefined };
}

/**
 * The status in an open or attach reply, each field kept only when it is well formed. The level and the levels (1.9)
 * come here as well as in status frames, so the Thinking menu shows from the start and after a reload.
 */
function statusFrom(result: Record<string, unknown>): Partial<StatusLine> {
  const pick = <T>(key: string, ok: (v: unknown) => boolean) => (ok(result[key]) ? { [key]: result[key] as T } : {});
  return {
    ...pick<StatusLine['mode']>('mode', isMode),
    ...pick<string>('model', (v) => typeof v === 'string'),
    ...pick<boolean>('auto', (v) => typeof v === 'boolean'),
    ...pick<boolean>('planMode', (v) => typeof v === 'boolean'),
    ...pick<StatusLine['think']>('think', isThink),
    ...thinkLevelsFrom(result),
    ...pick<string | null>('title', (v) => typeof v === 'string' || v === null),
    ...busyFrom(result),
    ...pick<string>('cwd', (v) => typeof v === 'string'),
    ...contextFrom(result),
  };
}

/** Why the page does not hear from a conversation it was asked to show, in words for the owner. */
export interface Stopped {
  message: string;
  /** There is no such conversation any more, or never was: asking again cannot bring it. */
  gone?: true;
}

/** What the page says of a conversation it let go of because every connection dropped as it attached. */
const GAVE_UP: Stopped = {
  message: `The connection dropped ${MAX_ATTACH_DROPS} times in a row while Quail was opening this conversation, so it stopped trying.`,
};

/** What the page says of a conversation that was deleted, here or on another page or device. */
const DELETED: Stopped = { message: 'This conversation was deleted.', gone: true };

/** What it says of one it showed that the engine no longer has, when it did not hear why: it was offline. */
const GONE: Stopped = {
  message: 'Quail no longer has this conversation. It was deleted, or closed before anything was said in it.',
  gone: true,
};

/**
 * Every conversation the page has open, kept current from the connection's event frames. It follows each one, so a
 * reconnect attaches it again from its last seq; a reply that says `reset` starts it over from empty before the
 * replay folds in.
 */
export class Conversations {
  private readonly states = new Map<string, ConversationState>();
  private readonly resetCounts = new Map<string, number>();
  /** The engine generation each conversation's seq was counted by, from the hub's last open or attach reply. */
  private readonly generations = new Map<string, string>();
  /** The number of the newest fence sent for each conversation; the answer to an older one says nothing. */
  private readonly fences = new Map<string, number>();
  /**
   * The conversations whose replay or rebuild is still arriving. Their frames fold in without telling the page, which
   * is told once when the fence comes back: a reopened conversation's history is hundreds of frames, and drawing the
   * transcript after each one made the page visibly scroll through it all.
   */
  private readonly replaying = new Set<string>();
  /**
   * The conversations being started over from a reset reply whose replay is not all in yet. The replay's frames are
   * the saved conversation under borrowed seqs, the newest ones the engine has used, so the last seq of one cut short
   * says nothing about which frames were missed: the next attach must start it over (see generationOf).
   */
  private readonly rebuilding = new Set<string>();
  /** The conversations the page may have missed something of since the connection dropped, until a replay is in. */
  private readonly behind = new Set<string>();
  /** Why the page does not hear from a conversation it was asked to show; it is asked for again by attach(). */
  private readonly stops = new Map<string, Stopped>();
  /** The conversations the engine said it closed, until it says what came of the change it closed them for. */
  private readonly closed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly telling = oncePerFrame(() => {
    for (const fn of this.listeners) fn();
  });

  /** `now` is the page's clock, which times the turns the page watches run; a test gives its own. */
  constructor(
    private readonly connection: Connection,
    private readonly now: () => number = Date.now,
  ) {
    connection.onState((state) => {
      if (state !== 'offline') return;
      cutSentImages();
      for (const id of this.states.keys()) this.behind.add(id);
    });
    connection.onEvent((frame) => {
      // The images this page sent are kept beside the transcript (sent.ts): a rebuilt transcript or a closed
      // conversation lets them go. A reset frame comes in order with every frame before it, so the page knows what
      // the messages it replays are.
      if (frame.controller?.kind === 'transcript.reset') resetSentImages(frame.sessionId, 'heard');
      if (frame.controller?.kind === 'session.closed') {
        forgetSentImages(frame.sessionId);
        this.closed.add(frame.sessionId);
      }
      const state = this.states.get(frame.sessionId) ?? emptyConversation();
      const next = applyFrame(state, frame, this.now());
      // The rebuild comes straight after the reset, as a replay does after its reply: wait it out the same way.
      if (next !== state && frame.controller?.kind === 'transcript.reset') {
        // The page draws the reset, so it knows what follows is a rebuild (nothing in it moves or is read aloud).
        this.set(frame.sessionId, withPhase({ ...next, caughtUp: false }, frame.sessionId));
        this.fence(frame.sessionId);
      } else if (next !== state || !this.states.has(frame.sessionId)) {
        this.set(frame.sessionId, next, STREAMS.has(frame.event?.type ?? ''));
      }
    });
    connection.onSaved(({ deleted }) => this.savedChanged(deleted));
  }

  /**
   * The saved conversations changed. One that was deleted is over. The engine closes a conversation for a delete or a
   * removed project before it makes the change, so one that was closed and is not deleted is asked for again: it opens
   * from its save, or the engine says why it cannot.
   */
  private savedChanged(deleted: string[]): void {
    for (const id of deleted) {
      moveDeleted(id, this.states.get(id));
      this.closed.delete(id);
      if (!this.states.has(id)) continue;
      this.connection.unfollow(id);
      this.stop(id, DELETED);
    }
    for (const id of [...this.closed]) void this.attach(id).catch(() => {});
  }

  get(sessionId: string): ConversationState | undefined {
    return this.states.get(sessionId);
  }

  /**
   * Why the page does not hear from a conversation, or undefined while it does or is still asking. Kept with the
   * conversation, so an answer that comes when the owner is on another page is not said there.
   */
  stopped(sessionId: string): Stopped | undefined {
    return this.stops.get(sessionId);
  }

  /** How many times a conversation was rebuilt from a replay. */
  resets(sessionId: string): number {
    return this.resetCounts.get(sessionId) ?? 0;
  }

  /** Whether the page has caught up with a conversation's replay, so what arrives now is live (see fence). */
  caughtUp(sessionId: string): boolean {
    return this.states.get(sessionId)?.caughtUp ?? false;
  }

  /**
   * Whether the page holds everything said in a conversation: it has caught up, and on this connection. After a drop
   * `caughtUp` stays as it was until the engine answers the next attach, though a reply may have come meanwhile.
   */
  holdsAll(sessionId: string): boolean {
    return this.caughtUp(sessionId) && !this.behind.has(sessionId);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Opens a conversation (new, resumed or continued) and follows it; resolves with its session id. */
  async open(params: MethodParams<'session.open'>): Promise<string> {
    const result = await this.connection.request('session.open', params);
    const sessionId = String(result.sessionId);
    this.stops.delete(sessionId);
    // A page that still holds this conversation from an earlier engine (closed and reopened since) starts it over:
    // the new engine numbers its frames from 1, and applyFrame drops any at or below the old lastSeq.
    const otherEngine = this.generationChanged(sessionId, result);
    const engine = this.noteGeneration(sessionId, result);
    if (otherEngine) {
      this.resetCounts.set(sessionId, this.resets(sessionId) + 1);
      resetSentImages(sessionId, 'missed');
    }
    // Joining a running conversation can bring a rebuilt replay, as an attach can.
    if ('reset' in result && result.reset === true) this.rebuilding.add(sessionId);
    const known = otherEngine ? undefined : this.states.get(sessionId);
    const opened = known ?? { ...emptyConversation(statusFrom(result)), ...viewerFrom(result), ...mockupsFrom(result) };
    this.set(sessionId, withPhase({ ...opened, ...engine, caughtUp: false }, sessionId));
    this.follow(sessionId);
    // A resumed conversation's history follows the reply, and so does a running one's: the hub answers an open that
    // resumes it with its attach reply, which says nothing of `resumed`. A new conversation pays one round trip.
    this.fence(sessionId);
    return sessionId;
  }

  /**
   * Follows a conversation the hub is already running (another tab's, or one reopened from a link). Rejects only with
   * the engine's refusal, or when the connection has let go of the conversation: over a dropped connection it goes on
   * waiting, as the page shows that it is reconnecting. `stopped` then says why. One that is gone is not asked for.
   */
  async attach(sessionId: string): Promise<void> {
    this.closed.delete(sessionId);
    const known = this.stops.get(sessionId);
    if (known?.gone) throw new Error(known.message);
    if (this.stops.delete(sessionId)) this.notify();
    this.follow(sessionId);
    const ask = async () => {
      const stopped = this.stops.get(sessionId);
      if (stopped) throw new Error(stopped.message);
      return this.connection.request('session.attach', {
        sessionId,
        afterSeq: this.lastSeq(sessionId),
        ...this.generationOf(sessionId),
      });
    };
    try {
      this.attached(sessionId, await untilAnswered(ask));
    } catch (e) {
      this.refused(sessionId, e as RequestError);
      throw e;
    }
  }

  /** The conversation did not attach: `why` is the engine's refusal, or that the connection let go of it. */
  private refused(sessionId: string, why: Partial<RequestError> & Error): void {
    // The engine said meanwhile that it was deleted, which says more than there being none.
    if (this.stops.get(sessionId)?.gone) return;
    const gone = why.code === 'notFound';
    if (gone) {
      this.connection.unfollow(sessionId);
      moveDeleted(sessionId, this.states.get(sessionId));
    }
    if (gone && this.states.has(sessionId)) this.stop(sessionId, GONE);
    else this.stop(sessionId, { message: why.message, ...(gone ? { gone } : {}) });
  }

  private stop(sessionId: string, why: Stopped): void {
    this.stops.set(sessionId, why);
    this.notify();
  }

  submit(sessionId: string, text: string, o: { queue?: boolean; images?: string[] } = {}) {
    return this.connection.request('turn.submit', { sessionId, text, ...o });
  }

  private follow(sessionId: string): void {
    this.connection.follow(sessionId, {
      lastSeq: () => this.lastSeq(sessionId),
      generation: () => this.generationOf(sessionId).generation,
      attached: (result) => this.attached(sessionId, result),
      refused: (why) => this.refused(sessionId, why),
      letGo: () => this.stop(sessionId, GAVE_UP),
    });
  }

  private lastSeq(sessionId: string): number {
    return this.states.get(sessionId)?.lastSeq ?? 0;
  }

  /**
   * The engine generation to send beside `lastSeq`. None while a rebuild is unfinished: the hub resets a client that
   * has a seq and names no generation, and one that has none yet is sent everything anyway.
   */
  private generationOf(sessionId: string): { generation?: string } {
    const generation = this.rebuilding.has(sessionId) ? undefined : this.generations.get(sessionId);
    return generation === undefined ? {} : { generation };
  }

  private generationChanged(sessionId: string, result: Record<string, unknown>): boolean {
    const before = this.generations.get(sessionId);
    return before !== undefined && typeof result.generation === 'string' && result.generation !== before;
  }

  /** Notes the engine's generation in an open or attach reply, and gives it for the conversation's state. */
  private noteGeneration(sessionId: string, { generation }: Record<string, unknown>): { generation?: string } {
    if (typeof generation !== 'string') return {};
    this.generations.set(sessionId, generation);
    return { generation };
  }

  private attached(sessionId: string, result: Record<string, unknown>): void {
    this.stops.delete(sessionId);
    this.closed.delete(sessionId);
    const engine = this.noteGeneration(sessionId, result);
    const status = statusFrom(result);
    if (result.reset === true) {
      this.rebuilding.add(sessionId);
      this.resetCounts.set(sessionId, this.resets(sessionId) + 1);
      // Frames were missed: no image can be tied to a replayed message by its number and words any more.
      resetSentImages(sessionId, 'missed');
      const fresh = { ...emptyConversation(status), ...engine, ...viewerFrom(result), ...mockupsFrom(result) };
      this.set(sessionId, withPhase(fresh, sessionId));
    } else {
      const state = this.states.get(sessionId) ?? emptyConversation();
      const next = {
        ...state,
        status: { ...state.status, ...status },
        ...engine,
        ...viewerFrom(result),
        ...mockupsFrom(result),
        caughtUp: false,
      };
      this.set(sessionId, withPhase(next, sessionId));
    }
    this.fence(sessionId);
  }

  /**
   * Waits out a replay. A replay or rebuild has no end mark: the hub writes it as one run of frames straight after
   * the attach reply (hub.ts attachTo), the engine straight after a resumed open's reply (host.ts, its `after`) and
   * straight after a transcript.reset (host.ts resetTranscript), with no wait between. The socket keeps order, so
   * the answer to a request sent once the reply or reset is here (a session.snapshot, read and dropped) comes after
   * the replay's last frame. The conversation is caught up when it does. A fence that fails leaves it not caught up
   * until the next attach, and a newer fence makes the answer to an older one mean nothing.
   */
  private fence(sessionId: string): void {
    const n = (this.fences.get(sessionId) ?? 0) + 1;
    this.fences.set(sessionId, n);
    this.replaying.add(sessionId);
    const newest = () => this.fences.get(sessionId) === n;
    this.connection.request('session.snapshot', { sessionId }).then(
      () => {
        if (!newest()) return;
        this.replaying.delete(sessionId);
        this.rebuilding.delete(sessionId);
        this.behind.delete(sessionId);
        const state = this.states.get(sessionId);
        if (state) this.set(sessionId, withPhase({ ...state, caughtUp: true }, sessionId));
      },
      () => {
        // Not caught up, but what arrived is shown, and so is every frame after it.
        if (!newest()) return;
        this.replaying.delete(sessionId);
        this.notify();
      },
    );
  }

  /**
   * Keeps a conversation's state, and tells the page unless the conversation is replaying (see `replaying`). After a
   * `streamed` frame it tells it once per frame drawn: a delta each is more renders than the page can do, and it fell
   * seconds behind the engine. Anything else is told at once, with the deltas before it.
   */
  private set(sessionId: string, state: ConversationState, streamed = false): void {
    const known = this.states.has(sessionId);
    this.states.set(sessionId, state);
    if (known && this.replaying.has(sessionId)) return;
    if (streamed) this.telling.soon();
    else this.notify();
  }

  private notify(): void {
    this.telling.now();
  }
}

export type { ControllerLine };
