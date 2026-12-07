import type { PinnedFacts } from '../agent/compaction';
import type { Session } from '../agent/session';
import { type Mode, routeModel } from '../config';
import { createSession } from '../modes';

/**
 * What /exit (or /quit, or a second ctrl+c) does. A running turn is aborted first so quail leaves at once instead of
 * waiting for the model to finish. The offer to remember facts from a chat needs another model call, so it is only
 * made when nothing was running: someone who quits mid-turn wants out now.
 */
export function exitSteps(o: { busy: boolean; mode: Mode; userTurns: number }): {
  abortTurn: boolean;
  offerMemories: boolean;
} {
  return { abortTurn: o.busy, offerMemories: !o.busy && o.mode === 'chat' && o.userTurns >= 2 };
}

/** A saved session as /resume loads it (the parts that make a Session). */
export interface SavedSession {
  id: string;
  mode: string;
  model: string;
  title: string | null;
  messages: Session['messages'];
  /** The egress taint saved with it: '' for none, null when saved before quail kept it. */
  egress?: string | null;
  /** The pinned facts compaction carried forward, and the summary rendered from them; absent before they were kept. */
  pinned?: PinnedFacts;
  summary?: string;
}

/**
 * The session /resume switches to: the saved conversation, with this run's choices kept. The --allow and --deny
 * rules, auto mode, plan mode (code mode only) and the think setting were picked for this run, not for the session
 * on disk, so resuming another conversation mustn't reset them.
 */
export function resumeSession(current: Session, saved: SavedSession): Session {
  const mode: Mode = saved.mode === 'code' || saved.mode === 'ask' ? saved.mode : 'chat';
  const next = createSession({
    config: current.config,
    mode,
    cwd: current.cwd,
    model: saved.model,
    id: saved.id,
    messages: saved.messages,
    title: saved.title,
    egress: saved.egress ?? null,
    pinned: saved.pinned,
    summary: saved.summary,
    rules: current.cliRules,
  });
  next.auto = current.auto;
  next.think = current.think;
  next.planMode = mode === 'code' && current.planMode;
  next.worktree = current.worktree;
  return next;
}

/**
 * The session /code or /chat switches to: this conversation (same id, title and messages) in the other mode, so it
 * gets that mode's system prompt and tools. Like /resume it keeps this run's rules, auto, think and worktree, and
 * also what this conversation built up: tools answered "always", checkpoints and compaction facts. Plan mode and the
 * task plan carry over only into code mode. The model follows the new mode's default from config, unless this one was
 * picked by hand (/model, /heavy, -m or a resumed session's model), which the person meant to keep.
 */
export function switchMode(current: Session, mode: 'chat' | 'code'): Session {
  const modeDefault = routeModel(current.config, current.config.models[current.mode]);
  const model = current.model === modeDefault ? current.config.models[mode] : current.model;
  const next = createSession({
    config: current.config,
    mode,
    cwd: current.cwd,
    model,
    id: current.id,
    messages: current.messages,
    title: current.title,
    rules: current.cliRules,
  });
  next.auto = current.auto;
  next.think = current.think;
  next.planMode = mode === 'code' && current.planMode;
  next.worktree = current.worktree;
  next.summary = current.summary;
  next.pinned = current.pinned;
  next.egress = current.egress; // the same conversation, so the same taint
  next.allowed = current.allowed; // shared, as with subagents: an "always" answered later counts in both
  if (mode === 'code') next.plan = current.plan; // chat has no plan tool to keep it up to date
  next.checkpoints = current.checkpoints ?? next.checkpoints; // so /rewind reaches turns from before a round trip
  return next;
}
