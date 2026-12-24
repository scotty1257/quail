import { Attention, notificationFor } from '../../src/interaction/attention';
import type { Connection } from './connection';
import type { liveActivity } from './live';

/** What a page's notices need from the page; a test passes plain functions. */
export interface PageAttention {
  connection: Pick<Connection, 'onEvent' | 'onState' | 'isReady' | 'request'>;
  /** The marks the sidebar draws, so the title's count and the notices agree with it. */
  live: Pick<ReturnType<typeof liveActivity>, 'view' | 'subscribe'>;
  /** Whether the owner can't see the page. */
  hidden: () => boolean;
  now: () => number;
  /** The folder of a conversation this page follows. */
  cwdOf: (sessionId: string) => string;
  /** Whether what a followed conversation sends now is live, and not the replay that follows a (re)connection. */
  caughtUp: (sessionId: string) => boolean;
  /** Shows a notification and returns how to take it away. One with the `tag` of another replaces it. */
  show: (notice: { title: string; body: string; tag?: string }) => () => void;
  /** How many conversations wait for their owner, told whenever that may have changed. */
  onWaiting: (count: number) => void;
}

/**
 * Tells the owner what needs them while quail web is out of sight. That a conversation waits comes from the engine's
 * `live` frames, which cover every conversation and not just those this page follows; that a followed one finished or
 * failed comes from its own frames, and only once the page has caught up: an error replayed after a reconnect may be
 * long past. ui.notify and ui.notifyAfter are the engine's, read on every connection, so they hold after a reload and
 * on every device.
 */
export function watchAttention(o: PageAttention): void {
  /** As the engine said on this connection; until it has, what config.ts defaults them to. */
  let settings = { on: true, afterSeconds: 20 };
  /** The conversations whose wait has been dealt with, each with how to take its notice away if one was shown. */
  const told = new Map<string, () => void>();
  /** The last approval or question each followed conversation asked, which says which of the two it is. */
  const asked = new Map<string, unknown>();
  /** Whether the marks are the engine's as of this connection. Offline they are empty, which says nothing. */
  let current = false;

  const announce = async (sessionId: string) => {
    if (!settings.on) return;
    try {
      // For its folder, which the page has only for the conversations it follows.
      const { sessions } = await o.connection.request('session.live', {});
      const session = sessions.find((s) => s.sessionId === sessionId);
      if (!session?.waiting || !told.has(sessionId)) return;
      const notice = notificationFor({ kind: 'approval', block: asked.get(sessionId) }, session.cwd);
      // Every hidden tab hears of the wait, so they share a tag and the browser shows one notice between them.
      told.set(sessionId, o.show({ ...notice, tag: `quail-waiting-${sessionId}` }));
    } catch {
      // The connection dropped: it is told once there is one again, if it still waits.
      told.delete(sessionId);
    }
  };

  const check = () => {
    const waiting = new Set([...o.live.view()].filter(([, activity]) => activity === 'waiting').map(([id]) => id));
    o.onWaiting(waiting.size);
    // Going offline empties the marks before this module hears of the state, and that answers nothing.
    if (!current || !o.connection.isReady()) return;
    for (const [id, takeAway] of told) {
      if (waiting.has(id)) continue;
      told.delete(id);
      takeAway();
    }
    for (const id of waiting) {
      if (told.has(id)) continue;
      told.set(id, () => {});
      if (o.hidden()) void announce(id);
    }
  };

  const turns = new Attention({
    hidden: o.hidden,
    now: o.now,
    notify: ({ title, body }) => void o.show({ title, body }),
    onCounts: () => {},
    notifyAfterMs: () => settings.afterSeconds * 1000,
    wants: (sessionId) => settings.on && o.caughtUp(sessionId),
  });

  o.connection.onEvent((f) => {
    const kind = f.controller?.kind;
    if (kind === 'approval.requested') asked.set(f.sessionId, f.controller);
    else if (kind === 'turn.started' || kind === 'turn.ended') turns.onFrame(f, o.cwdOf(f.sessionId));
  });
  o.connection.onState((state) => {
    current = false;
    if (state !== 'ready') return;
    // Asked after live.ts asked the same on this connection, so its marks are in by the time this is answered.
    o.connection.request('session.live', {}).then(
      ({ notify }) => {
        // An engine from before protocol 1.25 doesn't say.
        settings = notify ?? settings;
        current = true;
        check();
      },
      () => {},
    );
  });
  o.live.subscribe(check);
}
