import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { storeEpisode } from '../src/memory/episodes';
import * as store from '../src/store/db';
import { capturedUpto, setCapturedUpto } from '../src/store/memory';

beforeEach(() => {
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-archive-')), 'quail.db'));
});

const saved = (id: string) =>
  store.saveSession(
    { id, mode: 'code', model: 'small', title: 'Fix the parser', cwd: '/x/proj' },
    [
      { role: 'user', content: 'fix it' },
      { role: 'assistant', content: 'done' },
    ],
    'egress-taint',
    {
      pinned: { files: ['a.ts'] } as never,
      summary: 'earlier',
      checkpoints: [{ sha: 'a'.repeat(40), label: 'fix it', messageCount: 0, time: 1 }],
      compacted: { away: 4, turns: 2 },
      view3d: undefined,
      textHeldBack: 5,
    },
  );

it('a save leaves the messages queued in the conversation as they are', () => {
  saved('live');
  queue('live', '[{"text":"next"}]');
  saved('live');
  expect(store.loadSessionById('live')?.queued).toBe('[{"text":"next"}]');
});

/** Leaves these messages waiting in the conversation saved under `id`. */
const queue = (id: string, queued: string) => store.changeQueue(store.loadSessionById(id)?.uid ?? '', () => queued);

describe('archiveSession', () => {
  it('moves the whole saved conversation to the new id and leaves nothing under the old one', () => {
    saved('live');
    store.pinSession('live', true);
    const row = store.getDb().prepare('SELECT * FROM sessions WHERE id = ?').get('live') as Record<string, unknown>;

    expect(store.archiveSession('live', 'archived')).toBe(true);

    expect(store.hasSession('live')).toBe(false);
    const moved = store.getDb().prepare('SELECT * FROM sessions WHERE id = ?').get('archived') as Record<
      string,
      unknown
    >;
    expect(moved).toEqual({ ...row, id: 'archived' });
    expect(store.loadCheckpoints('archived')).toHaveLength(1);
    expect(store.listSessions('code').map((r) => [r.id, r.title])).toEqual([['archived', 'Fix the parser']]);
    expect(store.pinnedSessions().map((r) => r.id)).toEqual(['archived']);
  });

  it('takes the queued messages along, which another window may have left in it', () => {
    saved('live');
    queue('live', '[{"text":"next"}]');
    store.archiveSession('live', 'archived');
    expect(store.loadSessionById('archived')?.queued).toBe('[{"text":"next"}]');
  });

  it('moves nothing when no conversation is saved under the id', () => {
    expect(store.archiveSession('live', 'archived')).toBe(false);
    expect(store.hasSession('archived')).toBe(false);
  });

  it('takes the capture cursor and the episode along, so the live id starts fresh', () => {
    saved('live');
    setCapturedUpto('live', 6);
    storeEpisode({
      sessionId: 'live',
      title: 'Parser',
      summary: 'Fixed it.',
      topics: ['parser'],
      mode: 'code',
      cwd: '/x',
      at: 100,
    });

    store.archiveSession('live', 'archived');

    expect(capturedUpto('live')).toBe(0);
    expect(capturedUpto('archived')).toBe(6);
    const episodes = store.getDb().prepare('SELECT session_id, at FROM episodes').all() as {
      session_id: string;
      at: number;
    }[];
    expect(episodes.map((e) => e.session_id)).toEqual(['archived']);
    // Newer than it was, so sync sends it again under its new id.
    expect(episodes[0].at).toBeGreaterThan(100);
    const found = store.getDb().prepare("SELECT session_id FROM episodes_fts WHERE episodes_fts MATCH 'parser'").all();
    expect(found).toEqual([{ session_id: 'archived' }]);
  });

  it('moves the memory records even when no conversation row was saved', () => {
    setCapturedUpto('live', 3);
    expect(store.archiveSession('live', 'archived')).toBe(false);
    expect(capturedUpto('live')).toBe(0);
    expect(capturedUpto('archived')).toBe(3);
  });
});
