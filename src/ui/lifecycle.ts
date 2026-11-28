import type { Session } from '../agent/session';
import type { Mode } from '../config';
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
    rules: current.cliRules,
  });
  next.auto = current.auto;
  next.think = current.think;
  next.planMode = mode === 'code' && current.planMode;
  next.worktree = current.worktree;
  return next;
}
