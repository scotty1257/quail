import type { Message } from 'ollama';
import type { PinnedFacts } from '../agent/compaction';
import { forkTitle } from '../agent/fork';
import { touchedPlan } from '../agent/revise';
import type { Session } from '../agent/session';
import { isMode, type Mode, routeModel } from '../config';
import { createSession } from '../modes';
import { type CompactedCount, queuedCounts, type SavedAt, sessionImages } from '../store/db';
import { ASK_EXPERT } from '../tools/expert';
import { MONEY_TOOL } from '../tools/money';

/**
 * What /exit (or /quit, or a second ctrl+c) does. A running turn is aborted first so quail leaves at once instead of
 * waiting for the model to finish. The offer to remember facts from a chat needs another model call, so it is only
 * made when nothing was running: someone who quits mid-turn wants out now. Captures that wait, as of a conversation
 * that was left for this one, are read either way, and ctrl+c skips them (requestExit in src/ui/app.tsx).
 */
export function exitSteps(o: {
  busy: boolean;
  mode: Mode;
  userTurns: number;
  capture?: 'auto' | 'ask' | 'off';
  /** Session.holdsMoney: no facts are taken from such a conversation but those the owner asks for in it. */
  holdsMoney?: boolean;
}): {
  abortTurn: boolean;
  offerMemories: boolean;
} {
  // With automatic capture (memory.capture = auto) facts were saved as the chat went, so there is nothing to review.
  const ask = (o.capture ?? 'ask') === 'ask';
  const offerMemories = ask && !o.busy && !o.holdsMoney && o.mode === 'chat' && o.userTurns >= 2;
  return { abortTurn: o.busy, offerMemories };
}

/** A saved session as /resume loads it (the parts that make a Session). */
export interface SavedSession extends SavedAt {
  mode: string;
  model: string;
  title: string | null;
  messages: Message[];
  /** The egress taint saved with it: '' for none, null when saved before quail kept it. */
  egress?: string | null;
  /** What it had read, as saved with it (LabelGuard.toSave); null when saved before quail kept that. */
  label?: string | null;
  /** The pinned facts compaction carried forward, and the summary rendered from them; absent before they were kept. */
  pinned?: PinnedFacts;
  summary?: string;
  /** Whether it holds the owner's money records (Session.holdsMoney). */
  holdsMoney?: boolean;
  /** The 3D viewer's scene as saved (JSON text, checked when restored); null or absent when no part was open. */
  view3d?: string | null;
  /** The mockups as saved (JSON text, checked when restored); null or absent when there were never any. */
  mockups?: string | null;
  /** What compaction had taken from its front; null when saved before quail kept that. */
  compacted?: CompactedCount | null;
  /** Where it holds a call written as text that didn't run (Session.textHeldBack); absent for none. */
  textHeldBack?: number;
  /** The conversation's size as the model's server last counted it; 0 or absent when unknown. */
  promptTokens?: number;
  /** What /web had set in it; absent when it followed the config. */
  grounding?: Session['grounding'];
}

/**
 * The parts of a saved conversation that the Session carrying it on is made from; nothing when there is none. Every
 * way back into a conversation (/resume, `quail -r` and `-c`, the hub's open and its reopen after an idle close) passes
 * these, so none of them can leave one out: a reopened conversation without its compaction count put back the wrong
 * turn's files (#211), and one without its images had the model answer about a picture it no longer had (#351).
 */
export function savedConversation(saved: SavedSession | undefined) {
  if (!saved) return {};
  return {
    id: saved.id,
    messages: sessionImages(saved.id, saved.messages),
    title: saved.title,
    egress: saved.egress ?? null,
    holdsMoney: saved.holdsMoney,
    label: saved.label ?? null,
    pinned: saved.pinned,
    summary: saved.summary,
    compacted: saved.compacted,
    textHeldBack: saved.textHeldBack,
    promptTokens: saved.promptTokens,
    webChoice: saved.grounding,
    view3d: saved.view3d,
    savedMockups: saved.mockups,
    savedAt: { id: saved.id, uid: saved.uid, rev: saved.rev },
  };
}

/**
 * Says that messages wait in the conversation a terminal opened, which has a queue of its own and can't send them;
 * undefined when none does.
 */
export function waitingNotice({ savedId }: Pick<Session, 'savedId'>): string | undefined {
  const count = savedId === undefined ? undefined : queuedCounts().get(savedId);
  if (!count) return;
  const [wait, them] = count === 1 ? ['A message waits', 'it'] : [`${count} messages wait`, 'them'];
  return `${wait} in this conversation. Open it in the desktop app or quail web to send ${them}.`;
}

/**
 * The id of the saved conversation a session is. When another window wrote in it too, that is the second copy this one
 * went on in: the row under the session's own id is the other window's then, and can be gone to like any other.
 */
export const savedAs = ({ id, savedId }: Pick<Session, 'id' | 'savedId'>): string => savedId ?? id;

/**
 * The session /resume switches to: the saved conversation, with this run's choices kept. The --allow and --deny
 * rules, auto mode and plan mode (code mode only) were picked for this run, not for the session on disk, so
 * resuming another conversation mustn't reset them. The thinking level belongs to the model (keepThink). /web belongs
 * to each conversation, but a run that turned search off doesn't get it back by going to another one. `savedIn` is
 * the folder its calls ran in, when that isn't this run's (SessionInit.savedIn). The last argument says whether it has
 * ask_expert and the money tool, for a fork; any other conversation has each when it is offered now.
 */
export function resumeSession(
  current: Session,
  saved: SavedSession,
  savedIn?: string,
  { expert, money }: { expert?: boolean; money?: boolean } = {},
): Session {
  const mode: Mode = isMode(saved.mode) ? saved.mode : 'chat';
  const next = createSession({
    config: current.config,
    mode,
    cwd: current.cwd,
    savedIn,
    model: saved.model,
    ...savedConversation(saved),
    rules: current.cliRules,
    drawsCards: current.drawsCards,
    expert,
    money,
  });
  next.auto = current.auto;
  if (current.grounding === 'off') next.grounding = 'off';
  keepThink(current, next);
  next.planMode = mode === 'code' && current.planMode;
  next.worktree = current.worktree;
  return next;
}

/**
 * The session /fork goes on in: a copy of `current`'s conversation, or of its first `count` messages, saved as one of
 * its own. It is opened as /resume opens any other, so it keeps this run's choices, and gets with that what no row
 * says: the plan (unless a turn that was left out wrote it, as after a cut), and the prompt and tools as the original
 * sent them, so the model's cache is reused. That is why it has ask_expert and the money tool when the original does,
 * even with no expert to ask or no account any more: a call then says so, while a tool that is declared and missing
 * would be an error. What the owner allowed for the session is not copied: they answered for the other conversation. A
 * deny rule the original keeps from a settings file that is broken or gone holds in the copy too (keepLooking).
 * `current` goes on as it was. Throws when the copy can't be saved.
 */
export function forkSession(current: Session, count: number): Session {
  const leftOut = current.conversation.view.messages.slice(count);
  const saved = current.saveFork(forkTitle(current.title), count);
  const has = (name: string) => current.tools.some((tool) => tool.name === name);
  const next = resumeSession(current, saved, current.savedIn, { expert: has(ASK_EXPERT), money: has(MONEY_TOOL) });
  next.egress.fromElsewhere = current.egress.fromElsewhere;
  next.toldGone = current.toldGone;
  next.toldThinking = new Set(current.toldThinking);
  next.keepLooking(current);
  if (!touchedPlan(leftOut)) next.plan = structuredClone(current.plan);
  next.sharePrefix(current);
  return next;
}

/**
 * Carries the thinking level across to the next session when it runs the same model. A different model keeps the
 * level the new session started at, its saved `[thinking.models]` level or the mode's `[think]` switch: a level set
 * for one model may not suit, or be offered by, another.
 */
function keepThink(current: Session, next: Session): void {
  if (next.model === current.model) next.think = current.think;
}

/**
 * The session /code, /work or /chat switches to: this conversation (same id, title and messages) in the other mode,
 * so it gets that mode's system prompt and tools. Like /resume it keeps this run's rules, auto and worktree, and also
 * what this conversation built up: tools answered "always", checkpoints and compaction facts. Plan mode and the task
 * plan carry over only into code mode. The model follows the new mode's default from config, unless this one was
 * picked by hand (/model, /heavy, -m or a resumed session's model), which the person meant to keep; the thinking level
 * goes with the model (keepThink).
 */
export function switchMode(current: Session, mode: 'chat' | 'code' | 'work'): Session {
  const modeDefault = routeModel(current.config, current.config.models[current.mode]);
  const model = current.model === modeDefault ? current.config.models[mode] : current.model;
  const next = createSession({
    config: current.config,
    mode,
    cwd: current.cwd,
    savedIn: current.savedIn,
    model,
    id: current.id,
    // The same conversation, handed over: its messages, summary, numbers and memos go on, and the old Session can no
    // longer change it.
    conversation: current.conversation.handOver(),
    savedCopy: current.savedCopy,
    history: current.history,
    title: current.title,
    rules: current.cliRules,
    drawsCards: current.drawsCards,
    // The same conversation, so the same open part and scene, the same mockups, and the same pages and allowed sites.
    viewer3d: current.viewer3d,
    mockups: current.mockups,
    browser: current.browser,
  });
  next.auto = current.auto;
  next.grounding = current.grounding;
  next.webChoice = current.webChoice;
  next.toldGone = current.toldGone;
  next.toldThinking = new Set(current.toldThinking);
  keepThink(current, next);
  next.planMode = mode === 'code' && current.planMode;
  next.worktree = current.worktree;
  // The same conversation, so the same taint, the same label and the same addresses.
  next.egress = current.egress;
  next.labels = current.labels;
  next.openable = current.openable;
  next.textHeldBack = current.textHeldBack; // and the model still has the call from the text before it
  next.keepLooking(current);
  next.allowed = current.allowed; // shared, as with subagents: an "always" answered later counts in both
  if (mode === 'code') next.plan = current.plan; // chat and work have no plan tool to keep it up to date
  return next;
}

export type CloseStepKind =
  | 'stopInput'
  | 'denyPending'
  | 'abortTurn'
  | 'offerMemories'
  | 'save'
  | 'stopOwnedProcesses'
  | 'finishWorktree'
  | 'closeStore'
  | 'acknowledge';

export interface CloseStep {
  kind: CloseStepKind;
  reason: string;
}

export interface ClosePlan {
  steps: CloseStep[];
  /** True when the worktree has uncommitted changes, so it is left on disk for the person to look at. */
  retainWorktree: boolean;
}

/**
 * The order both clients (the terminal and the Mac app) follow when a session closes. It is data, so a test pins the
 * order and neither client can drift from it. It only describes this session's resources, never another window's.
 * Input stops first so nothing new is typed in; a pending approval is answered no before the turn is aborted, so
 * nothing runs after the window closes; the memory offer is only planned when exitSteps allows it, so a quit mid-turn
 * never starts a model call.
 */
export function closePlan(o: {
  busy: boolean;
  pendingDecision: boolean;
  mode: Mode;
  userTurns: number;
  hasJobs: boolean;
  worktree?: { clean: boolean };
}): ClosePlan {
  const exit = exitSteps({ busy: o.busy, mode: o.mode, userTurns: o.userTurns });
  const steps: CloseStep[] = [
    { kind: 'stopInput', reason: 'Keyboard and mouse input stops, so nothing new is typed in.' },
  ];
  if (o.pendingDecision) {
    steps.push({
      kind: 'denyPending',
      reason: 'A pending approval is answered no, so nothing runs after the window closes.',
    });
  }
  if (exit.abortTurn) {
    steps.push({ kind: 'abortTurn', reason: 'The running turn is aborted, so the session leaves at once.' });
  }
  if (exit.offerMemories) {
    steps.push({ kind: 'offerMemories', reason: 'Facts from this chat are offered for memory before quitting.' });
  }
  steps.push({ kind: 'save', reason: 'The conversation is saved so /resume can pick it up.' });
  steps.push({ kind: 'stopOwnedProcesses', reason: stopReason(o.hasJobs) });
  if (o.worktree) {
    const reason = o.worktree.clean
      ? 'The worktree has no changes, so it is removed.'
      : 'The worktree is kept with uncommitted changes, so they are not lost.';
    steps.push({ kind: 'finishWorktree', reason });
  }
  steps.push({ kind: 'closeStore', reason: 'The session database is closed.' });
  steps.push({ kind: 'acknowledge', reason: 'The session reports that it has closed.' });
  return { steps, retainWorktree: o.worktree !== undefined && !o.worktree.clean };
}

/** Why the owned-process step runs. Background jobs are named first when there are any: they are what a person loses. */
function stopReason(hasJobs: boolean): string {
  const others = 'MCP servers, language servers and voice started by this session are stopped.';
  return hasJobs
    ? `Background jobs this session started are stopped, and its ${others[0].toLowerCase()}${others.slice(1)}`
    : others;
}
