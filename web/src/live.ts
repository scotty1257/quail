import type { Connection, LiveFrame } from './connection';

/** What the sidebar marks a conversation with: the engine works in it, or it waits for an answer from its owner. */
export type ChatActivity = 'running' | 'waiting';

/** The conversations with a mark, by id. A new map each time one changes, as useSyncExternalStore needs. */
export type Activities = ReadonlyMap<string, ChatActivity>;

const NONE: Activities = new Map();

/** Waiting wins: a turn that waits for an approval is running too, and only its owner can move it on. */
const activityOf = (s: { running: boolean; waiting: boolean }): ChatActivity | undefined =>
  s.waiting ? 'waiting' : s.running ? 'running' : undefined;

/**
 * Which conversations run or wait, whether or not any page shows them. The engine tells every client when that
 * changes (the `live` frame); what it was before this page connected comes from session.live, asked on every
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
      ({ sessions }) =>
        set(
          new Map(
            sessions.flatMap((s) => {
              const activity = activityOf({ running: s.busy, waiting: s.waiting });
              return activity ? [[s.sessionId, activity] as const] : [];
            }),
          ),
        ),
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
