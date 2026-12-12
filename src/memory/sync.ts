import type { Config } from '../config';
import { saveKey, storedKey } from '../credentials';
import {
  applyEvent,
  type MemoryEvent,
  type MemoryRecord,
  markSynced,
  restateRecord,
  saveSyncCursor,
  syncCursor,
  unsyncedEvents,
} from '../store/memory';
import { type Episode, episodesSince, storeEpisode } from './episodes';
import { type Profile, storeProfile } from './profile';

/** The credentials.json entry that holds this Mac's device token for the cloud (`quail remote login`). */
export const REMOTE_KEY = 'quail-remote';

/** The page size the server serves and accepts (SYNC_PAGE in src/web/api.ts). */
const PAGE = 500;
/** A sync never holds anything up for long: past this, the cloud counts as unreachable until next time. */
const REQUEST_MS = 10_000;

export type SyncResult =
  | { pushed: number; pulled: number }
  /** The cloud couldn't be reached or failed; every change waits in the journal for the next sync. */
  | { offline: true }
  /** The cloud refused this Mac's token, or there is none: `quail remote login` again. */
  | { signedOut: true }
  /** memory.remote is unset: memory stays on this Mac. */
  | { local: true };

/** Raised inside a sync to end it with that result. */
class Stop extends Error {
  constructor(readonly result: SyncResult) {
    super('sync stopped');
  }
}

/**
 * Brings this Mac's memory and the cloud's together. The cloud is home and decides the order: the Mac pushes its
 * unsynced events (the server ignores any it already has, so a repeat is harmless) and marks them synced, then pulls
 * every event after its cursor and applies it. Each memory then takes the record of its latest event in the server's
 * order, so two edits of one memory settle the same way everywhere and the earlier one stays in the history.
 * Episodes go both ways; the profile comes from the cloud only. Never throws.
 */
export async function syncMemory(c: Config): Promise<SyncResult> {
  const remote = c.memory.remote?.replace(/\/+$/, '');
  if (!remote) return { local: true };
  const token = storedKey(REMOTE_KEY);
  if (!token) return { signedOut: true };
  const call = (path: string, body?: unknown) => request(remote, token, path, body);
  try {
    const cursor = syncCursor(remote);
    const pushed = await pushEvents(call);
    cursor.episodesPushed = await pushEpisodes(call, cursor.episodesPushed);
    const pulled = await pullEvents(call, cursor);
    cursor.episodesPulled = await pullEpisodes(call, cursor.episodesPulled);
    // The profile is built on the cloud and only read here; a 404 means none has been built yet.
    const profile = (await call('/api/memory/profile')) as Profile | undefined;
    if (profile?.sections) storeProfile(profile);
    saveSyncCursor(remote, cursor);
    return { pushed, pulled };
  } catch (e) {
    if (e instanceof Stop) return e.result;
    return { offline: true };
  }
}

type Call = (path: string, body?: unknown) => Promise<Record<string, unknown> | undefined>;

async function pushEvents(call: Call): Promise<number> {
  let pushed = 0;
  const pending = unsyncedEvents();
  for (let i = 0; i < pending.length; i += PAGE) {
    const page = pending.slice(i, i + PAGE);
    const reply = (await call('/api/memory/events', { events: page })) as { accepted: string[]; duplicates: string[] };
    markSynced([...reply.accepted, ...reply.duplicates]);
    pushed += reply.accepted.length;
  }
  return pushed;
}

/** Sends this device's episodes from `since` on; returns the time to send from next. */
async function pushEpisodes(call: Call, since: number): Promise<number> {
  const episodes = episodesSince(since, PAGE);
  if (episodes.length) await call('/api/memory/episodes', { episodes });
  return Math.max(since, ...episodes.map((e) => e.at + 1));
}

/** Applies the cloud's events after the cursor, then restates each touched memory in the server's order. */
async function pullEvents(call: Call, cursor: { eventsAfter: number }): Promise<number> {
  let pulled = 0;
  for (;;) {
    const reply = (await call(`/api/memory/events?after=${cursor.eventsAfter}&limit=${PAGE}`)) as {
      events: MemoryEvent[];
      next: number;
    };
    const latest = new Map<string, MemoryRecord>();
    for (const e of reply.events) {
      if (applyEvent({ ...e, synced: true }) === 'applied') pulled++;
      latest.set(e.memoryUid, e.record);
    }
    for (const [uid, record] of latest) restateRecord(uid, record);
    cursor.eventsAfter = reply.next;
    if (reply.events.length < PAGE) return pulled;
  }
}

async function pullEpisodes(call: Call, since: number): Promise<number> {
  const reply = (await call(`/api/memory/episodes?since=${since}`)) as { episodes: Episode[] };
  for (const e of reply.episodes) storeEpisode(e);
  return Math.max(since, ...reply.episodes.map((e) => e.at + 1));
}

/** One call to the cloud: its JSON reply, undefined for a 404, Stop for a refused token, a throw for anything else. */
async function request(remote: string, token: string, path: string, body?: unknown) {
  const res = await fetch(`${remote}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_MS),
  });
  if (res.status === 401) throw new Stop({ signedOut: true });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`the cloud answered ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * The one sentence a front end shows after a background sync, or undefined when there is nothing to say: a sync that
 * worked, or memory that is local by choice, is silent.
 */
export function syncNotice(result: SyncResult, remote: string): string | undefined {
  if ('offline' in result) return `Memory sync: ${remote} could not be reached. Changes wait here for the next sync.`;
  if ('signedOut' in result)
    return `Memory sync: this Mac is signed out of ${remote}. Run quail remote login ${remote}.`;
  return undefined;
}

/** A sync in the background (the terminal starting): resolves to the notice to show, if any. Never rejects. */
export function backgroundSync(c: Config): Promise<string | undefined> {
  return syncMemory(c).then((result) => syncNotice(result, c.memory.remote));
}

/** How a sync someone asked for went (`/memory sync`, `quail remote status`), with its tone. */
export function syncSummary(result: SyncResult, remote: string): { text: string; tone: 'ok' | 'info' | 'error' } {
  if ('local' in result) {
    return {
      text: 'Memory stays on this Mac. Run quail remote login <address> to share it with quail web.',
      tone: 'info',
    };
  }
  if ('signedOut' in result) {
    return { text: `This Mac is not signed in to ${remote}. Run quail remote login ${remote}.`, tone: 'error' };
  }
  if ('offline' in result) {
    return { text: `${remote} could not be reached. Changes wait here and go at the next sync.`, tone: 'error' };
  }
  return { text: `Memory syncs with ${remote}. Sent ${result.pushed}, received ${result.pulled}.`, tone: 'ok' };
}

/** Forget this Mac's token (`quail remote logout`). The cloud keeps it until it is revoked in Settings. */
export function forgetRemoteToken(): void {
  saveKey(REMOTE_KEY, undefined);
}
