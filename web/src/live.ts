import type { Connection, LiveFrame } from './connection';

/**
 * What the lists mark a conversation with: the engine works in it, it waits for an answer from its owner, or it has a
 * reply that no page has shown them (sessions.seen).
 */
export type ChatActivity = 'running' | 'waiting' | 'unseen';

/** The conversations with a mark, by id. A new map each time one changes, as useSyncExternalStore needs. */
export type Activities = ReadonlyMap<string, ChatActivity>;

const NONE: Activities = new Map();

/**
 * Waiting wins: a turn that waits for an approval is running too, and only its owner can move it on. A reply that was
 * not seen comes last: more is on its way to a conversation that runs.
 */
const activityOf = (s: { running: boolean; waiting: boolean; unseen?: boolean }): ChatActivity | undefined =>
  s.waiting ? 'waiting' : s.running ? 'running' : s.unseen ? 'unseen' : undefined;

/**
 * Which conversations run, wait or have a new reply, whether or not any page shows them. The engine tells every client
 * when that changes (the `live` frame); what it was before this page connected comes from session.live, asked on every
 * connection. While offline there are no marks: the page can't know, and a stale one would say work goes on.
 */
export function liveActivity(connection: Pick<Connection, 'onLive' | 'onState' | 'request'>): {
  view: () => Activities;
  subscribe: (fn: () => void) => () => void;
} {
  let view = NONE;
  const listeners = new Set<() => void>();
  const set = (next: Activities) => {
    if (next.size === 0 && view.size === 0) return;
    view = next;
    for (const fn of [...listeners]) fn();
  };

  connection.onLive((f: LiveFrame) => {
    const activity = activityOf(f);
    if (view.get(f.sessionId) === activity) return;
    const next = new Map(view);
    if (activity) next.set(f.sessionId, activity);
    else next.delete(f.sessionId);
    set(next);
  });
  connection.onState((state) => {
    if (state !== 'ready') return set(NONE);
    connection.request('session.live', {}).then(
      ({ sessions, unseen = [] }) => {
        // An unseen one need not be open in the engine. Its place among the open ones says more, so it comes after.
        const marks = new Map<string, ChatActivity>(unseen.map((id) => [id, 'unseen']));
        for (const s of sessions) {
          const activity = activityOf({ running: s.busy, waiting: s.waiting });
          if (activity) marks.set(s.sessionId, activity);
        }
        set(marks);
      },
      // The marks start with the next change instead.
      () => {},
    );
  });
  return {
    view: () => view,
    subscribe(fn) {
      listeners.add(fn);
      return () => void listeners.delete(fn);
    },
  };
}
