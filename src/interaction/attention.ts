/**
 * What needs the owner while the owner is away. An approval's `block` is its approval.requested line or its
 * transcript block; one that carries a `question` is a question from ask_user, which waits as an approval does.
 */
export type AttentionEvent =
  | { kind: 'approval'; block: unknown }
  | { kind: 'done' }
  | { kind: 'error' }
  /** A turn ended for the owner's message, and that was not sent: quail is not at work, and there is no reply. */
  | { kind: 'refused' };

/** The project's folder name, which is all a notification may say about where. */
function projectName(cwd: string): string {
  return cwd.split('/').filter(Boolean).at(-1) ?? 'Quail';
}

/** What waits for the owner: a question, an approval, or, when a client was told no more than that something does, that. */
function waitingText(block: unknown, project: string): string {
  if (block === undefined) return `The conversation in ${project} needs your answer.`;
  return `${isQuestion(block) ? 'A question' : 'An approval'} is waiting in ${project}.`;
}

/** Whether a waiting approval is a question the model asked (ask_user), not a call to allow. */
function isQuestion(block: unknown): boolean {
  if (typeof block !== 'object' || block === null) return false;
  const { question } = block as { question?: unknown };
  return typeof question === 'object' && question !== null;
}

/**
 * The notification for an event. It names the project and nothing else: a notification shows on a lock screen, so
 * it never carries the file, the command or the model's words (a question's text and options included).
 */
export function notificationFor(event: AttentionEvent, cwd: string): { title: string; body: string } {
  const project = projectName(cwd);
  switch (event.kind) {
    case 'approval':
      return { title: 'Quail is waiting for you', body: waitingText(event.block, project) };
    case 'done':
      return { title: 'Quail has finished', body: `The reply in ${project} is ready.` };
    case 'error':
      return { title: 'Quail stopped with an error', body: `Open ${project} to see what went wrong.` };
    case 'refused': {
      const body = `Your message in ${project} was not sent, so the work before it does not go on.`;
      return { title: 'Quail has stopped', body };
    }
  }
}

/** The tab title with how many things wait for the owner in front, as "(2) Quail". */
export function attentionTitle(base: string, waiting: number): string {
  return waiting > 0 ? `(${waiting}) ${base}` : base;
}

/** How many approvals wait for the owner and how many replies are being written, across every conversation. */
export interface AttentionCounts {
  waiting: number;
  running: number;
}

export interface AttentionDeps {
  /** Whether the owner is not looking at this conversation; asked per conversation, as the desktop app has many. */
  hidden: (sessionId: string) => boolean;
  now: () => number;
  notify: (n: { title: string; body: string; sessionId: string }) => void;
  /** Called whenever the waiting or running count changes, and on reset. */
  onCounts: (counts: AttentionCounts) => void;
  /** ui.notifyAfter, in milliseconds (per conversation when a function): a faster reply is not worth a notification. */
  notifyAfterMs: number | ((sessionId: string) => number);
  /** ui.notify for a conversation; without it, every conversation notifies. */
  wants?: (sessionId: string) => boolean;
}

/** When a frame came: when it was heard, by this client's clock, and when it happened, by the engine's, if it says. */
interface Moment {
  heard: number;
  at?: number;
}

/** When the work of the running turn began, and whether that was in the turn before, which ended for this one's message. */
interface Began extends Moment {
  carriesOn?: true;
}

/** Milliseconds between two frames, by one clock: the engine's when both say, as the client's may be set otherwise. */
function between(from: Moment, to: Moment): number {
  return from.at !== undefined && to.at !== undefined ? to.at - from.at : to.heard - from.heard;
}

/**
 * Watches every conversation's frames for what needs the owner: an approval, a slow reply finishing, an error. While
 * a conversation is hidden it raises a notification; the counts say how many approvals wait and how many turns run.
 * The platform parts are passed in, so a test drives it with plain functions.
 */
export class Attention {
  private readonly waiting = new Set<string>();
  private readonly started = new Map<string, Began>();
  /** The conversations whose turn has just ended for a message that carries its work on (turn.ended's `goesOn`). */
  private readonly goOn = new Set<string>();

  constructor(private readonly deps: AttentionDeps) {}

  /** `at` is when the frame's body happened by the engine's clock, which a replayed turn.started still tells. */
  onFrame(f: { sessionId: string; at?: number; controller?: unknown }, cwd: string): void {
    const now: Moment = { heard: this.deps.now(), ...(f.at === undefined ? {} : { at: f.at }) };
    const line = f.controller as
      | { kind?: string; decisionId?: string; turnId?: string; outcome?: string; turn?: number; goesOn?: boolean }
      | undefined;
    switch (line?.kind) {
      case 'approval.requested':
        this.waiting.add(`${f.sessionId}/${line.decisionId}`);
        this.raise(f.sessionId, { kind: 'approval', block: line }, cwd);
        this.report();
        return;
      case 'approval.answered':
      case 'approval.expired':
        this.waiting.delete(`${f.sessionId}/${line.decisionId}`);
        this.report();
        return;
      case 'turn.started':
        // Work that goes on in this turn is as long as both turns are.
        if (!this.goOn.delete(f.sessionId)) this.started.set(f.sessionId, now);
        else this.started.set(f.sessionId, { ...(this.started.get(f.sessionId) ?? now), carriesOn: true });
        this.report();
        return;
      case 'turn.ended': {
        if (line.goesOn) {
          this.goOn.add(f.sessionId);
          return;
        }
        const began = this.started.get(f.sessionId);
        this.started.delete(f.sessionId);
        this.report();
        if (line.outcome === 'error') {
          this.raise(f.sessionId, { kind: 'error' }, cwd);
          return;
        }
        const after = this.deps.notifyAfterMs;
        const limit = typeof after === 'number' ? after : after(f.sessionId);
        const slow = began !== undefined && between(began, now) >= limit;
        // A turn that stored no message has no number and no reply.
        const isRefused = began?.carriesOn && line.turn === undefined;
        if (line.outcome === 'done' && slow) this.raise(f.sessionId, { kind: isRefused ? 'refused' : 'done' }, cwd);
        return;
      }
    }
  }

  counts(): AttentionCounts {
    return { waiting: this.waiting.size, running: this.started.size };
  }

  /** Forgets everything in flight: the engine stopped, so no approval can be answered and no turn will end. */
  reset(): void {
    this.waiting.clear();
    this.started.clear();
    this.goOn.clear();
    this.report();
  }

  private raise(sessionId: string, event: AttentionEvent, cwd: string): void {
    if (this.deps.wants && !this.deps.wants(sessionId)) return;
    if (this.deps.hidden(sessionId)) this.deps.notify({ ...notificationFor(event, cwd), sessionId });
  }

  private report(): void {
    this.deps.onCounts(this.counts());
  }
}
