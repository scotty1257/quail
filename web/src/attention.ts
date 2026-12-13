/** What needs the owner while the tab is hidden. */
export type AttentionEvent = { kind: 'approval'; block: unknown } | { kind: 'done' } | { kind: 'error' };

/** The project's folder name, which is all a notification may say about where. */
function projectName(cwd: string): string {
  return cwd.split('/').filter(Boolean).at(-1) ?? 'Quail';
}

/**
 * The notification for an event. It names the project and nothing else: a notification shows on a lock screen, so
 * it never carries the file, the command or the model's words.
 */
export function notificationFor(event: AttentionEvent, cwd: string): { title: string; body: string } {
  const project = projectName(cwd);
  switch (event.kind) {
    case 'approval':
      return { title: 'Quail is waiting for you', body: `An approval is waiting in ${project}.` };
    case 'done':
      return { title: 'Quail has finished', body: `The reply in ${project} is ready.` };
    case 'error':
      return { title: 'Quail stopped with an error', body: `Open ${project} to see what went wrong.` };
  }
}

/** The tab title with how many things wait for the owner in front, as "(2) Quail". */
export function attentionTitle(base: string, waiting: number): string {
  return waiting > 0 ? `(${waiting}) ${base}` : base;
}

interface AttentionDeps {
  hidden: () => boolean;
  now: () => number;
  notify: (n: { title: string; body: string }) => void;
  setTitle: (title: string) => void;
  baseTitle: string;
  /** ui.notifyAfter, in milliseconds (per conversation when a function): a faster reply is not worth a notification. */
  notifyAfterMs: number | ((sessionId: string) => number);
  /** ui.notify for a conversation; without it, every conversation notifies. */
  wants?: (sessionId: string) => boolean;
}

/**
 * Watches every conversation's frames for what needs the owner: an approval, a slow reply finishing, an error. While
 * the tab is hidden it raises a notification; the title always shows how many approvals wait. The browser parts are
 * passed in, so a test drives it with plain functions.
 */
export class Attention {
  private readonly waiting = new Set<string>();
  private readonly started = new Map<string, number>();

  constructor(private readonly deps: AttentionDeps) {}

  onFrame(f: { sessionId: string; controller?: unknown }, cwd: string): void {
    const line = f.controller as { kind?: string; decisionId?: string; turnId?: string; outcome?: string } | undefined;
    switch (line?.kind) {
      case 'approval.requested':
        this.waiting.add(`${f.sessionId}/${line.decisionId}`);
        this.raise(f.sessionId, { kind: 'approval', block: line }, cwd);
        this.retitle();
        return;
      case 'approval.answered':
      case 'approval.expired':
        this.waiting.delete(`${f.sessionId}/${line.decisionId}`);
        this.retitle();
        return;
      case 'turn.started':
        this.started.set(f.sessionId, this.deps.now());
        return;
      case 'turn.ended': {
        const began = this.started.get(f.sessionId);
        this.started.delete(f.sessionId);
        if (line.outcome === 'error') {
          this.raise(f.sessionId, { kind: 'error' }, cwd);
          return;
        }
        const after = this.deps.notifyAfterMs;
        const limit = typeof after === 'number' ? after : after(f.sessionId);
        const slow = began !== undefined && this.deps.now() - began >= limit;
        if (line.outcome === 'done' && slow) this.raise(f.sessionId, { kind: 'done' }, cwd);
        return;
      }
    }
  }

  private raise(sessionId: string, event: AttentionEvent, cwd: string): void {
    if (this.deps.wants && !this.deps.wants(sessionId)) return;
    if (this.deps.hidden()) this.deps.notify(notificationFor(event, cwd));
  }

  private retitle(): void {
    this.deps.setTitle(attentionTitle(this.deps.baseTitle, this.waiting.size));
  }
}
