import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { CONFIG_FIELDS } from '../src/config/fields';
import { type DataContext, NEEDS_STRONG, serveData } from '../src/engine/data';
import { type HubConnection, SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import type { ProjectGlance, ProjectRow } from '../src/engine/protocol/results';
import { MAX_FRAME_BYTES } from '../src/engine/protocol/version';
import { DEFAULT_PROVIDERS, localBaseUrl, localProvider, remoteModel, setProviders } from '../src/llm/providers';
import { storeEpisode } from '../src/memory/episodes';
import { configPath } from '../src/paths';
import * as store from '../src/store/db';
import { addRecord, forgetRecord, recordByUid, supersedeRecord } from '../src/store/memory';
import { savedRows, savedStore } from '../web/src/saved';
import { deleteReport, SESSIONS_LIMIT, totalConversations } from '../web/src/sessions';
import { FakeOllama } from './fake-ollama';

type RequestFrame = Extract<Frame, { kind: 'request' }>;

const fake = new FakeOllama();
let n = 0;
let project = '';

beforeAll(async () => {
  await fake.start();
});
afterAll(() => fake.close());

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return { ...structuredClone(DEFAULTS), host: fake.host, models, memory: { capture: 'off', remote: '' } };
}

let ctx: DataContext;
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-data-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-data-config-')));
  vi.stubEnv('QUAIL_DEVICE', 'test-device');
  store.closeDb();
  fake.reset();
  project = realpathSync(mkdtempSync(join(tmpdir(), 'quail-data-proj-')));
  ctx = {
    config: testConfig(),
    cwdOf: (id) => (id === 'live1' ? project : undefined),
    isLive: (id) => id === 'live1',
    surface: () => 'web',
  };
});

/** Decodes the request as the transport would (so its params meet the protocol), then serves it. */
async function call(method: string, params: Record<string, unknown>) {
  n += 1;
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: `r${n}`, method, params }));
  if (!decoded.ok) throw new Error(`${method} does not decode: ${decoded.message}`);
  return serveData(ctx, decoded.frame as Parameters<typeof serveData>[1]);
}

async function result(method: string, params: Record<string, unknown> = {}) {
  const served = await call(method, params);
  if (!served.ok) throw new Error(`${method}: ${served.error.code} ${served.error.message}`);
  return served.result as Record<string, unknown>;
}

function saveSession(id: string, title: string, text = 'hello') {
  store.saveSession({ id, mode: 'chat', model: 'small', title, cwd: project }, [{ role: 'user', content: text }]);
}

/** Saves a conversation in a folder, last active `at`. */
function saveIn(cwd: string, id: string, at: number, mode = 'code') {
  store.saveSession({ id, mode, model: 'small', title: id, cwd }, [{ role: 'user', content: `about ${id}` }]);
  store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(at, id);
}

describe('sessions', () => {
  it('lets a running turn stream on while it searches', async () => {
    for (let i = 0; i < 40; i++) saveSession(`s-${i}`, 'Trip', 'two nights in Lisbon');
    // The test's clock: every query takes a second, so the search has to make way after each.
    let clock = 0;
    const timed = vi.spyOn(performance, 'now').mockImplementation(() => {
      clock += 1000;
      return clock;
    });
    let words = 0;
    let searching = true;
    const stream = () => {
      words++;
      if (searching) setImmediate(stream);
    };
    setImmediate(stream);
    const found = (await result('sessions.list', { query: 'lisbon' })).sessions as unknown[];
    searching = false;
    timed.mockRestore();
    expect(found).toHaveLength(40);
    expect(words).toBeGreaterThanOrEqual(4);
  });

  it('lists, searches, renames and deletes saved conversations', async () => {
    saveSession('s-one', 'First', 'about porto');
    saveSession('s-two', 'Second', 'about lisbon');
    const all = (await result('sessions.list', {})).sessions as { id: string }[];
    expect(all.map((s) => s.id).sort()).toEqual(['s-one', 's-two']);
    const found = (await result('sessions.list', { query: 'lisbon' })).sessions as { id: string }[];
    expect(found.map((s) => s.id)).toEqual(['s-two']);
    expect(await result('sessions.rename', { sessionId: 's-one', title: 'Porto trip' })).toEqual({ renamed: true });
    expect(store.loadSession('s-one')?.title).toBe('Porto trip');
    expect(await result('sessions.delete', { sessionIds: ['s-two'] })).toEqual({ deleted: 1 });
    expect(store.loadSession('s-two')).toBeUndefined();
  });

  it('lists each conversation with one sentence about it, when there is more to say than its title', async () => {
    saveSession('s-episode', 'Lisbon', 'hi');
    storeEpisode({
      sessionId: 's-episode',
      title: 'Lisbon',
      summary: 'The user planned four days in Lisbon. Flights were booked.',
      topics: ['lisbon'],
      mode: 'chat',
      cwd: project,
      at: 1,
    });
    const typed = 'Compare the ferry and the bridge for getting from Lisbon to Almada with two bicycles on a Sunday';
    saveSession('s-first', 'Renamed', `<context>\nnow\n</context>\n\n${typed}`);
    saveSession('s-same', 'hello', 'hello');
    type Row = { id: string; title: string; description?: string };
    const byId = (rows: Row[]) => Object.fromEntries(rows.map((r) => [r.id, r.description]));
    expect(byId((await result('sessions.list', {})).sessions as Row[])).toEqual({
      's-episode': 'The user planned four days in Lisbon.',
      's-first': typed,
      's-same': undefined,
    });
    // A search's rows are described the same way.
    expect(byId((await result('sessions.list', { query: 'almada' })).sessions as Row[])).toEqual({ 's-first': typed });
  });

  it('inspects one saved conversation by its whole id, without opening it', async () => {
    store.saveSession({ id: 's-look', mode: 'code', model: 'small', title: 'Parser', cwd: project }, [
      { role: 'user', content: 'Why does the parser drop the last token of a file that has no final newline?' },
      { role: 'assistant', content: 'It stops at the final newline.' },
      { role: 'user', content: '[automatic check] npm test failed' },
      { role: 'assistant', content: 'Fixed: the loop now runs to the end of the input.' },
    ]);
    expect(await result('sessions.inspect', { sessionId: 's-look' })).toEqual({
      session: expect.objectContaining({
        id: 's-look',
        mode: 'code',
        model: 'small',
        title: 'Parser',
        cwd: project,
        description: 'Why does the parser drop the last token of a file that has no final newline?',
      }),
      messages: 3,
      first: 'Why does the parser drop the last token of a file that has no final newline?',
      last: { role: 'assistant', text: 'Fixed: the loop now runs to the end of the input.' },
    });
    // Only what the dialog shows is sent: never the messages themselves, the egress mark or the checkpoints.
    const sent = (await result('sessions.inspect', { sessionId: 's-look' })).session as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual([
      'created',
      'cwd',
      'description',
      'id',
      'mode',
      'model',
      'title',
      'updated',
    ]);
    // A prefix names no conversation here, as with delete; nor does an id that is not saved.
    for (const sessionId of ['s-lo', 'nope']) {
      const refused = await call('sessions.inspect', { sessionId });
      expect(refused.ok === false && refused.error.code).toBe('notFound');
    }
    // It opened nothing: the conversation is not running afterwards.
    expect(ctx.isLive('s-look')).toBe(false);
  });

  it('says a conversation is damaged instead of passing on a JavaScript error', async () => {
    saveSession('s-cut', 'Cut short');
    store
      .getDb()
      .prepare(`UPDATE sessions SET messages = '[{"role":"user","content":"cut of' WHERE id = 's-cut'`)
      .run();
    const cut = await call('sessions.inspect', { sessionId: 's-cut' });
    expect(cut.ok === false && cut.error).toEqual({
      code: 'unavailable',
      message:
        "That conversation's saved messages are damaged and cannot be read. Delete it from the Conversations page, or run: quail sessions rm s-cut",
    });
    // Messages that parse but are not a list of messages are damaged too.
    saveSession('s-shape', 'Wrong shape');
    store.getDb().prepare(`UPDATE sessions SET messages = '{"role":"user"}' WHERE id = 's-shape'`).run();
    const shape = await call('sessions.inspect', { sessionId: 's-shape' });
    expect(shape.ok === false && shape.error).toEqual({
      code: 'unavailable',
      message: store.damagedSessionText('s-shape'),
    });
    // So is a list with one entry that is not a message. Continue conversation does not open it, so Quick inspect
    // does not show what is left of it as if it could be carried on.
    saveSession('s-null', 'One bad message');
    store
      .getDb()
      .prepare(`UPDATE sessions SET messages = ? WHERE id = 's-null'`)
      .run(
        JSON.stringify([
          { role: 'user', content: null },
          { role: 'user', content: 'What is left?' },
        ]),
      );
    const partly = await call('sessions.inspect', { sessionId: 's-null' });
    expect(partly.ok === false && partly.error).toEqual({
      code: 'unavailable',
      message: store.damagedSessionText('s-null'),
    });
  });

  it('inspects the conversation an id names, whatever a longer id that starts with it holds', async () => {
    saveSession('s-abc', 'Short', 'the short one');
    saveSession('s-abcdef', 'Longer');
    store
      .getDb()
      .prepare(`UPDATE sessions SET messages = 'not json', updated = updated + 1000 WHERE id = 's-abcdef'`)
      .run();
    expect(await result('sessions.inspect', { sessionId: 's-abc' })).toMatchObject({
      session: { id: 's-abc' },
      first: 'the short one',
    });
    // A prefix of a damaged conversation's id names no conversation.
    const prefix = await call('sessions.inspect', { sessionId: 's-abcd' });
    expect(prefix.ok === false && prefix.error.code).toBe('notFound');
  });

  it('lists conversations whose saved messages have the wrong shape, each marked as damaged', async () => {
    const shapes = [
      '',
      'null',
      '7',
      '"hello"',
      '{"role":"user","content":"hello"}',
      '[null, "hello", [], {"role":"user"}]',
    ];
    for (const [n, messages] of shapes.entries()) {
      saveSession(`s-shape-${n}`, `Shape ${n}`);
      store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, `s-shape-${n}`);
    }
    const listed = (await result('sessions.list', {})).sessions as { id: string; description?: string }[];
    expect(listed.map((s) => s.id).sort()).toEqual(shapes.map((_, n) => `s-shape-${n}`));
    expect(listed.map((s) => s.description)).toEqual(
      shapes.map(() => 'Its saved messages are damaged and cannot be read.'),
    );
    // A search that finds one by its title marks it too, and a healthy conversation is described as before.
    saveSession('s-fine', 'Fine', 'What is the capital of Peru?');
    const found = (await result('sessions.list', { query: 'Shape 3' })).sessions as { description?: string }[];
    expect(found.map((s) => s.description)).toEqual(['Its saved messages are damaged and cannot be read.']);
    const fine = (await result('sessions.list', { query: 'Fine' })).sessions as { description?: string }[];
    expect(fine.map((s) => s.description)).toEqual(['What is the capital of Peru?']);
  });

  it('deletes only whole ids, and never a conversation that is running', async () => {
    saveSession('s-abc', 'One');
    const prefix = await call('sessions.delete', { sessionIds: ['s-a'] });
    expect(prefix.ok === false && prefix.error.code).toBe('notFound');
    expect(store.loadSession('s-abc')).toBeDefined();
    saveSession('live1', 'Running');
    const live = await call('sessions.delete', { sessionIds: ['live1'] });
    expect(live.ok === false && live.error.code).toBe('busy');
  });

  describe('messages still waiting in a saved conversation', () => {
    const saveQueue = (id: string, queued: string) =>
      store.changeQueue(store.loadSessionById(id)?.uid ?? '', () => queued);
    const wait = (id: string, queue: { text: string; line?: string; images?: string[] }[]) =>
      saveQueue(id, JSON.stringify(queue));
    const waiting = async (params = {}) => {
      const rows = (await result('sessions.list', params)).sessions as { id: string; waiting?: number }[];
      return Object.fromEntries(rows.map((r) => [r.id, r.waiting]));
    };

    it('are counted in the list, and handed back by the delete, which nothing else has them from', async () => {
      saveSession('s-two', 'Two', 'about lisbon');
      saveSession('s-none', 'None');
      wait('s-two', [
        { text: 'count the owls', images: ['AAAA', 'BBBB'] },
        { text: 'a long prompt', line: '/brief' },
      ]);
      expect(await waiting()).toEqual({ 's-two': 2, 's-none': undefined });
      expect(await waiting({ query: 'lisbon' })).toEqual({ 's-two': 2 });
      expect(await result('sessions.delete', { sessionIds: ['s-none', 's-two'] })).toEqual({
        deleted: 2,
        waited: [{ sessionId: 's-two', items: ['count the owls', '/brief'], images: [2, 0] }],
      });
    });

    it('are not counted when they cannot be read, and do not keep the conversation from being deleted', async () => {
      saveSession('s-bad', 'Bad');
      saveQueue('s-bad', '[{"text":');
      expect(await waiting()).toEqual({ 's-bad': undefined });
      expect(await result('sessions.delete', { sessionIds: ['s-bad'] })).toEqual({ deleted: 1 });
    });

    it('keep the conversation when they are too long to hand back', async () => {
      saveSession('s-long', 'Long');
      wait('s-long', [{ text: 'x'.repeat(MAX_FRAME_BYTES) }]);
      const refused = await call('sessions.delete', { sessionIds: ['s-long'] });
      expect(refused.ok === false && refused.error).toEqual({
        code: 'tooLarge',
        message:
          'The messages waiting in that conversation are too long to hand back. Open it and send or remove them, then delete it.',
      });
      expect(store.hasSession('s-long')).toBe(true);
    });

    it('are counted from the index of the conversations that hold some', () => {
      saveSession('s-one', 'One');
      const plan = store.getDb().prepare(`EXPLAIN QUERY PLAN ${store.QUEUED_COUNTS}`).all() as { detail: string }[];
      expect(plan.map((p) => p.detail)).toEqual([
        expect.stringMatching(/^SCAN sessions USING (COVERING )?INDEX sessions_queued$/),
      ]);
    });
  });

  /** A saved conversation whose stored messages were overwritten, as a crash or a full disk can leave them. */
  function saveDamaged(id: string, messages: string) {
    saveSession(id, `Damaged ${id}`);
    store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(messages, id);
  }
  /** Stored messages that stop in the middle of a string, and ones that parse but are not a list of messages. */
  const CUT = '[{"role":"user","content":"cut of';
  const WRONG_SHAPE = '{"role":"user"}';
  const savedIds = () =>
    store
      .listSessions(undefined, 50)
      .map((r) => r.id)
      .sort();

  it('deletes a conversation whose saved messages are damaged', async () => {
    saveDamaged('s-cut', CUT);
    saveDamaged('s-shape', WRONG_SHAPE);
    saveSession('s-kept', 'Kept');
    expect(await call('sessions.delete', { sessionIds: ['s-cut'] })).toEqual({ ok: true, result: { deleted: 1 } });
    expect(await call('sessions.delete', { sessionIds: ['s-shape'] })).toEqual({ ok: true, result: { deleted: 1 } });
    expect(savedIds()).toEqual(['s-kept']);
  });

  it('deletes damaged conversations along with the healthy ones in one request, and counts them all', async () => {
    saveSession('s-one', 'One');
    saveDamaged('s-cut', CUT);
    saveSession('s-two', 'Two');
    saveDamaged('s-shape', WRONG_SHAPE);
    saveSession('s-kept', 'Kept');
    expect(await result('sessions.delete', { sessionIds: ['s-one', 's-cut', 's-two', 's-shape'] })).toEqual({
      deleted: 4,
    });
    expect(savedIds()).toEqual(['s-kept']);
  });

  it('keeps every refusal for a damaged conversation: a prefix, an unknown id and one that is open', async () => {
    saveDamaged('s-cut', CUT);
    saveSession('s-kept', 'Kept');
    const prefix = await call('sessions.delete', { sessionIds: ['s-cu'] });
    expect(prefix.ok === false && prefix.error).toEqual({
      code: 'notFound',
      message: 'No saved conversation has the id s-cu.',
    });
    // One id that is not saved refuses the whole request: nothing named with it is deleted.
    const unknown = await call('sessions.delete', { sessionIds: ['s-cut', 's-nobody', 's-kept'] });
    expect(unknown.ok === false && unknown.error).toEqual({
      code: 'notFound',
      message: 'No saved conversation has the id s-nobody.',
    });
    expect(savedIds()).toEqual(['s-cut', 's-kept']);
    saveDamaged('live1', CUT);
    const live = await call('sessions.delete', { sessionIds: ['s-cut', 'live1'] });
    expect(live.ok === false && live.error).toEqual({
      code: 'busy',
      message: 'That conversation is open. Close it, then delete it.',
    });
    expect(savedIds()).toEqual(['live1', 's-cut', 's-kept']);
  });

  it('deletes the conversation an id names when another id starts with it, and counts what went', async () => {
    saveSession('s-abc', 'Short');
    saveSession('s-abcdef', 'Longer');
    saveSession('ab', 'Two letters');
    expect(await result('sessions.delete', { sessionIds: ['s-abc'] })).toEqual({ deleted: 1 });
    expect(savedIds()).toEqual(['ab', 's-abcdef']);
    expect(await result('sessions.delete', { sessionIds: ['ab'] })).toEqual({ deleted: 1 });
    expect(savedIds()).toEqual(['s-abcdef']);
    // An id is matched as it is written: no wildcard, and no other case.
    for (const id of ['s-abc%', 's-abcde_', '%', 'S-ABCDEF', 's-abcdef ', 's-abcdef\u0000']) {
      const refused = await call('sessions.delete', { sessionIds: [id] });
      expect(refused.ok === false && refused.error.code).toBe('notFound');
    }
    expect(savedIds()).toEqual(['s-abcdef']);
  });

  it("the page's Delete selected takes a damaged conversation with the healthy ones, and reports what went", async () => {
    saveSession('s-one', 'One');
    saveDamaged('s-cut', CUT);
    saveDamaged('s-shape', WRONG_SHAPE);
    saveSession('live1', 'Running');
    saveSession('s-kept', 'Kept');
    // The page's request, as web/src/connection.ts makes it: a refusal rejects with the engine's code and sentence.
    const request = async (method: string, params: Record<string, unknown>) => {
      const served = await call(method, params);
      if (!served.ok) throw Object.assign(new Error(served.error.message), { code: served.error.code });
      return served.result;
    };
    // The page's store, listening as the page does: what it loads, and what it reads back after the delete.
    const saved = savedStore(request as never);
    const listed = () => savedRows(saved.view(), SESSIONS_LIMIT) ?? [];
    saved.subscribe(() => {}, SESSIONS_LIMIT);
    await vi.waitFor(() => expect(listed()).toHaveLength(5));
    const outcome = await saved.remove(['s-one', 's-cut', 's-shape', 'live1']);
    expect(outcome).toEqual({
      deleted: ['s-one', 's-cut', 's-shape'],
      gone: [],
      failed: [{ id: 'live1', reason: 'That conversation is open. Close it, then delete it.', code: 'busy' }],
    });
    expect(deleteReport(outcome)).toEqual({
      title: 'Deleted 3. 1 could not be deleted.',
      description: 'That conversation is open. Close it, then delete it.',
    });
    // What the page reads back for its list and its count.
    await vi.waitFor(() => expect(listed()).toHaveLength(2));
    const left = listed();
    expect(left.map((s) => s.id).sort()).toEqual(['live1', 's-kept']);
    expect(totalConversations(left, undefined)).toBe(2);
  });

  it('searches the messages past a damaged conversation, and finds the damaged one by its title', async () => {
    saveSession('s-one', 'First', 'about porto');
    saveDamaged('s-cut', CUT);
    saveDamaged('s-shape', WRONG_SHAPE);
    saveSession('s-two', 'Second', 'about lisbon');
    const found = async (query: string) =>
      ((await result('sessions.list', { query })).sessions as { id: string }[]).map((s) => s.id).sort();
    expect(await found('lisbon')).toEqual(['s-two']);
    expect(await found('about')).toEqual(['s-one', 's-two']);
    expect(await found('damaged s-cut')).toEqual(['s-cut']);
    expect(await found('damaged')).toEqual(['s-cut', 's-shape']);
  });

  it('renames a damaged conversation, and still says it cannot be read', async () => {
    saveDamaged('s-cut', CUT);
    expect(await result('sessions.rename', { sessionId: 's-cut', title: 'Lost notes' })).toEqual({ renamed: true });
    const listed = (await result('sessions.list', {})).sessions as { id: string; title: string }[];
    expect(listed).toMatchObject([{ id: 's-cut', title: 'Lost notes' }]);
    const inspected = await call('sessions.inspect', { sessionId: 's-cut' });
    expect(inspected.ok === false && inspected.error.message).toBe(store.damagedSessionText('s-cut'));
  });

  it('sends the text round the words with a conversation a search found in its messages', async () => {
    saveSession('s-msg', 'Lisbon', 'The tram to Belém leaves from Praça da Figueira every ten minutes.');
    saveSession('s-title', 'Belém by tram', 'hello');
    type Hit = { id: string; snippet?: string };
    const hits = (await result('sessions.list', { query: 'belém' })).sessions as Hit[];
    expect(Object.fromEntries(hits.map((h) => [h.id, h.snippet]))).toEqual({
      's-msg': 'The tram to Belém leaves from Praça da Figueira every ten minutes.',
      's-title': undefined,
    });
  });

  it('finds a conversation by what was said in it, not by a fact quail put in front of a message', async () => {
    const context = '<context>\nWhat you remember about the user:\n- lives in Lisbon (#3)\n</context>\n\n';
    saveSession('s-context', 'Weekend', `${context}what should I do this weekend?`);
    saveSession('s-typed', 'Dinner', `${context}book a table in Lisbon`);
    const hits = (await result('sessions.list', { query: 'lisbon' })).sessions as { id: string; snippet?: string }[];
    expect(hits).toMatchObject([{ id: 's-typed', snippet: 'book a table in Lisbon' }]);
  });

  it('searches the titles alone when asked to, best first, and leaves a search of the messages going', async () => {
    saveSession('s-old', 'Porto, then Lisbon', 'hello');
    saveSession('s-said', 'Dinner', 'a table in lisbon');
    saveSession('s-first', 'Lisbon', 'hello');
    await result('sessions.pin', { sessionId: 's-old', pinned: true });
    let searches = 0;
    ctx.searching = () => {
      searches += 1;
      return new AbortController().signal;
    };
    const titles = async (query: string, more = {}) =>
      (await result('sessions.list', { query, titles: true, ...more })).sessions as Record<string, unknown>[];
    expect((await titles('LISBON')).map((s) => s.id)).toEqual(['s-first', 's-old']);
    expect((await titles('lisbon porto')).map((s) => s.id)).toEqual(['s-old']);
    expect((await titles('lisbon', { limit: 1 })).map((s) => s.id)).toEqual(['s-first']);
    expect(searches).toBe(0);
    // What the search shows of each, and no more: a sentence about one is read from its messages.
    expect(Object.keys((await titles('porto'))[0]).sort()).toEqual([
      'created',
      'cwd',
      'id',
      'mode',
      'model',
      'title',
      'updated',
    ]);
    // Without words it is the list, as before.
    for (const query of ['', '  ']) expect(await titles(query)).toHaveLength(3);
  });

  describe('pinned to the top', () => {
    type Listed = { id: string; pinnedAt?: number; updated: number };
    const listed = async (params: Record<string, unknown> = {}) =>
      (await result('sessions.list', params)).sessions as Listed[];

    it('pins and unpins by the whole id, and lists the pinned ones first, marked with when they were pinned', async () => {
      for (const [i, id] of ['s-old', 's-mid', 's-new'].entries()) {
        saveSession(id, id);
        store
          .getDb()
          .prepare('UPDATE sessions SET updated = ? WHERE id = ?')
          .run(i + 1, id);
      }
      expect(await result('sessions.pin', { sessionId: 's-old', pinned: true })).toEqual({ pinned: true });
      const rows = await listed();
      expect(rows.map((r) => r.id)).toEqual(['s-old', 's-new', 's-mid']);
      expect(typeof rows[0].pinnedAt).toBe('number');
      expect(rows.slice(1).every((r) => !('pinnedAt' in r))).toBe(true);
      // Pinning changes nothing about when the conversation was last active.
      expect(rows[0].updated).toBe(1);
      expect(await result('sessions.pin', { sessionId: 's-old', pinned: false })).toEqual({ pinned: false });
      expect((await listed()).map((r) => r.id)).toEqual(['s-new', 's-mid', 's-old']);
    });

    it('lists a pinned conversation older than the limit reaches, and keeps to the limit', async () => {
      for (const [i, id] of ['s-1', 's-2', 's-3'].entries()) {
        saveSession(id, id);
        store
          .getDb()
          .prepare('UPDATE sessions SET updated = ? WHERE id = ?')
          .run(i + 1, id);
      }
      await result('sessions.pin', { sessionId: 's-1', pinned: true });
      expect((await listed({ limit: 2 })).map((r) => r.id)).toEqual(['s-1', 's-3']);
      expect((await listed({ limit: 2, mode: 'code' })).map((r) => r.id)).toEqual([]);
    });

    it('leaves room for the newest three of the rest, and always sends the one asked for by id', async () => {
      const save = (id: string, updated: number) => {
        saveSession(id, id);
        store.getDb().prepare('UPDATE sessions SET updated = ? WHERE id = ?').run(updated, id);
      };
      for (let i = 1; i <= 9; i++) {
        save(`s-p${i}`, i);
        await result('sessions.pin', { sessionId: `s-p${i}`, pinned: true });
        store.getDb().prepare('UPDATE sessions SET pinned_at = ? WHERE id = ?').run(i, `s-p${i}`);
      }
      for (let i = 1; i <= 20; i++) save(`s-${i}`, 100 + i);
      const ids = async (params: Record<string, unknown>) => (await listed(params)).map((r) => r.id);
      const pins = ['s-p9', 's-p8', 's-p7', 's-p6', 's-p5'];
      expect(await ids({ limit: 8 })).toEqual([...pins, 's-20', 's-19', 's-18']);
      // The page's open conversation, however old, with when it was last saved.
      expect(await ids({ limit: 8, include: 's-1' })).toEqual([...pins, 's-20', 's-19', 's-1']);
      expect((await listed({ limit: 8, include: 's-1' })).at(-1)?.updated).toBe(101);
      expect(await ids({ limit: 8, include: 's-p1' })).toEqual([...pins.slice(0, 4), 's-p1', 's-20', 's-19', 's-18']);
      expect(await ids({ limit: 8, include: 's-20' })).toEqual([...pins, 's-20', 's-19', 's-18']);
      // One not saved yet, or the start of an id, adds nothing.
      expect(await ids({ limit: 8, include: 'not-saved' })).toEqual([...pins, 's-20', 's-19', 's-18']);
      expect(await ids({ limit: 8, include: 's-' })).toEqual([...pins, 's-20', 's-19', 's-18']);
    });

    it('marks the pinned ones among a search’s hits', async () => {
      saveSession('s-a', 'Porto', 'porto');
      saveSession('s-b', 'Lisbon', 'lisbon too');
      await result('sessions.pin', { sessionId: 's-b', pinned: true });
      const hits = await listed({ query: 'o' });
      expect(Object.fromEntries(hits.map((r) => [r.id, typeof r.pinnedAt]))).toEqual({
        's-a': 'undefined',
        's-b': 'number',
      });
    });

    it('refuses an id that is not saved exactly as written, and pins nothing', async () => {
      saveSession('s-abcd', 'Whole');
      for (const sessionId of ['s-ab', 's-abc%', 'S-ABCD', 'nobody']) {
        const refused = await call('sessions.pin', { sessionId, pinned: true });
        expect(refused.ok === false && refused.error.code, sessionId).toBe('notFound');
      }
      expect(store.pinnedSessions()).toEqual([]);
      // The protocol takes a plain yes or no, and nothing more.
      await expect(call('sessions.pin', { sessionId: 's-abcd', pinned: 'yes' })).rejects.toThrow(/does not decode/);
      await expect(call('sessions.pin', { sessionId: 's-abcd' })).rejects.toThrow(/does not decode/);
      await expect(call('sessions.pin', { sessionId: 's-abcd', pinned: true, extra: 1 })).rejects.toThrow(
        /does not decode/,
      );
      expect(store.pinnedSessions()).toEqual([]);
    });

    it('pins a conversation whose saved messages are damaged', async () => {
      saveDamaged('s-cut', CUT);
      expect(await result('sessions.pin', { sessionId: 's-cut', pinned: true })).toEqual({ pinned: true });
      expect((await listed()).map((r) => r.id)).toEqual(['s-cut']);
    });
  });
});

describe('memory', () => {
  it('lists by kind and text, edits, forgets, restores and shows history', async () => {
    const porto = addRecord({ text: 'Lives in Porto.', kind: 'fact', source: 'user' });
    addRecord({ text: 'Prefers tea.', kind: 'preference', source: 'auto' });
    const prefs = (await result('memory.list', { kind: 'preference' })).memories as { text: string }[];
    expect(prefs.map((m) => m.text)).toEqual(['Prefers tea.']);
    const byText = (await result('memory.list', { query: 'porto' })).memories as { uid: string }[];
    expect(byText.map((m) => m.uid)).toEqual([porto.uid]);
    await result('memory.edit', { uid: porto.uid, text: 'Lives in Lisbon.' });
    await result('memory.forget', { uid: porto.uid });
    expect(((await result('memory.list', {})).memories as unknown[]).length).toBe(1);
    await result('memory.restore', { uid: porto.uid });
    const history = (await result('memory.history', { uid: porto.uid })).events as { op: string }[];
    expect(history.map((e) => e.op)).toEqual(['add', 'edit', 'delete', 'restore']);
  });

  it('finds and lists a memory older than the newest 500', async () => {
    addRecord({ text: 'Is allergic to penicillin.', source: 'user' });
    for (let i = 0; i < 500; i++) addRecord({ text: `Fact number ${i}.`, source: 'user' });
    const found = await result('memory.list', { query: 'penicillin' });
    expect(found).toEqual({ memories: [expect.objectContaining({ text: 'Is allergic to penicillin.' })] });
    const all = await result('memory.list', {});
    expect((all.memories as unknown[]).length).toBe(501);
    expect(all.more).toBeUndefined();
  });

  it('cuts a list that would not fit in a frame, says how many it left out, and gives them when asked', async () => {
    const texts = Array.from({ length: 600 }, (_, i) => `${i} ${'é'.repeat(1900)}`);
    for (const text of texts) addRecord({ text, source: 'user' });
    const seen: string[] = [];
    let after: string | undefined;
    for (let replies = 1; ; replies++) {
      const reply = await result('memory.list', after ? { after } : {});
      expect(Buffer.byteLength(JSON.stringify(reply))).toBeLessThan(MAX_FRAME_BYTES);
      const memories = reply.memories as { uid: string; text: string }[];
      seen.push(...memories.map((m) => m.text));
      expect(reply.more ?? 0).toBe(texts.length - seen.length);
      // A memory forgotten between two replies is still a place to go on from.
      if (replies === 1) await result('memory.forget', { uid: memories[memories.length - 1].uid });
      if (!reply.more) {
        expect(replies).toBeGreaterThan(1);
        break;
      }
      after = memories[memories.length - 1].uid;
    }
    expect(seen).toEqual(texts.toReversed());
    const lost = await call('memory.list', { after: 'nope' });
    expect(lost.ok === false && lost.error.code).toBe('notFound');
  });

  it('memory.undo restores the superseded fact', async () => {
    const old = addRecord({ text: 'Works at Acme.', kind: 'fact', source: 'user' });
    supersedeRecord(old.uid, { text: 'Works at Globex.', kind: 'fact', source: 'auto' });
    const undone = await result('memory.undo', {});
    expect(String(undone.notice)).toMatch(/Undid/);
    const texts = ((await result('memory.list', {})).memories as { text: string }[]).map((m) => m.text);
    expect(texts).toEqual(['Works at Acme.']);
  });

  it('memory.undo says where to undo a change made under another name: the Memory page takes no commands', async () => {
    addRecord({ text: 'Works at Acme.', source: 'user' });
    store.getDb().exec("UPDATE memory_events SET origin = 'cloud'");
    const { notice } = await result('memory.undo', {});
    expect(notice).toMatch(/To undo it, type \/memory undo #\d+ in a conversation\.$/);
  });

  it('adds a fact, lists people and episodes, and shows the profile', async () => {
    const added = await result('memory.add', { text: 'My sister is Ana.' });
    expect((added.memory as { text: string }).text).toBe('My sister is Ana.');
    expect(await result('memory.people', {})).toEqual({ people: expect.any(Array) });
    expect(await result('episodes.list', {})).toEqual({ episodes: [] });
    expect(await result('memory.profile', {})).toEqual({ profile: null });
  });

  it('refuses an edit to a fact another device forgot, and leaves it as it was', async () => {
    const porto = addRecord({ text: 'Lives in Porto.', kind: 'fact', source: 'user' });
    forgetRecord(porto.uid);
    const refused = await call('memory.edit', { uid: porto.uid, text: 'Lives in Lisbon.' });
    expect(refused.ok === false && refused.error).toEqual({
      code: 'notFound',
      message:
        'This fact was forgotten or replaced after the page loaded, so your change was not saved. To keep it, copy your text and add it as a new fact.',
    });
    expect(recordByUid(porto.uid)).toMatchObject({ text: 'Lives in Porto.', status: 'deleted' });
  });

  it('saves an edit only over the text it was made from, and leaves a fact that changed since as it is', async () => {
    const porto = addRecord({ text: 'Lives in Porto.', kind: 'fact', source: 'user' });
    const edit = (text: string, was?: string) =>
      call('memory.edit', { uid: porto.uid, text, ...(was === undefined ? {} : { was }) });
    expect(await edit('Lives in Faro.', 'Lives in Porto.')).toMatchObject({ ok: true });
    const refused = await edit('Lives in Braga.', 'Lives in Porto.');
    expect(refused.ok === false && refused.error).toEqual({
      code: 'stale',
      message:
        'This fact changed after the page loaded, so your change was not saved. Look at what it says now, then save again to replace it.',
    });
    expect(recordByUid(porto.uid)).toMatchObject({ text: 'Lives in Faro.', status: 'active' });
    // The same change made on both sides loses nothing, and neither does asking twice when the first answer was lost.
    expect(await edit('Lives in Faro.', 'Lives in Porto.')).toMatchObject({ ok: true });
    // A page from before 1.25 does not say what it edited: it saves as it always did.
    expect(await edit('Lives in Evora.')).toMatchObject({ ok: true });
    expect(recordByUid(porto.uid)).toMatchObject({ text: 'Lives in Evora.' });
  });

  it('finds a fact whichever way an accented letter was stored, and leaves the fact as it was written', async () => {
    const written = ['Drinks café com leite.', 'Drinks café solo.'].map((t, i) => t.normalize(i ? 'NFD' : 'NFC'));
    for (const text of written) addRecord({ text, source: 'user' });
    for (const query of ['CAFÉ'.normalize('NFC'), 'café'.normalize('NFD')]) {
      const { memories } = (await result('memory.list', { query })) as { memories: { text: string }[] };
      expect(memories.map((m) => m.text).sort()).toEqual([...written].sort());
    }
  });

  it('says which past conversations are still saved here: memory keeps the summary of one that was deleted', async () => {
    saveSession('s-kept', 'Lisbon');
    for (const [sessionId, at] of [
      ['s-kept', 2],
      ['s-deleted', 1],
    ] as const)
      storeEpisode({
        sessionId,
        title: sessionId,
        summary: 'A trip.',
        topics: [],
        mode: 'chat',
        cwd: project,
        at,
        label: '{}',
      });
    for (const params of [{}, { query: 'trip' }]) {
      const episodes = (await result('episodes.list', params)).episodes as { sessionId: string; saved: boolean }[];
      expect(Object.fromEntries(episodes.map((e) => [e.sessionId, e.saved]))).toEqual({
        's-kept': true,
        's-deleted': false,
      });
      // What it had read is for quail's own guards.
      for (const e of episodes) expect(e).not.toHaveProperty('label');
    }
  });

  it('refuses an unknown memory', async () => {
    const r = await call('memory.forget', { uid: 'nope' });
    expect(r.ok === false && r.error.code).toBe('notFound');
  });
});

describe('settings', () => {
  it('lists the fields with their values and saves one', async () => {
    const fields = (await result('config.fields', {})).fields as { key: string; value: unknown }[];
    expect(fields.find((f) => f.key === 'ui.notify')?.value).toBe(ctx.config.ui.notify);
    expect(await result('config.set', { key: 'maxSteps', value: 40 })).toMatchObject({ saved: true });
    expect(readFileSync(configPath(), 'utf8')).toMatch(/maxSteps = 40/);
  });

  it('config.set drops the spaces around text, as the terminal does, and keeps the ones inside', async () => {
    await result('config.set', { key: 'imageModel', value: '  google/gemini-3.1-flash-image \t' });
    await result('config.set', { key: 'userName', value: ' Ann Lee ' });
    expect(readFileSync(configPath(), 'utf8')).toContain('imageModel = "google/gemini-3.1-flash-image"');
    expect(readFileSync(configPath(), 'utf8')).toContain('userName = "Ann Lee"');
  });

  it("config.set refuses a voice the speech engine doesn't have, with the ones it has", async () => {
    const r = await call('config.set', { key: 'voice.name', value: ' Samantha ' });
    expect(r.ok === false && r.error).toEqual({
      code: 'invalid',
      message: expect.stringMatching(/^"Samantha" is not a Caramel-2 voice: use one of caramel-2-female, /),
    });
    await result('config.set', { key: 'voice.engine', value: 'say' });
    await result('config.set', { key: 'voice.name', value: 'Samantha' });
    expect(await shown('voice.name')).toBe('Samantha');
  });

  it('config.set says which saved voice a new speech engine cannot use, and nothing when it can', async () => {
    writeFileSync(configPath(), '[voice]\nengine = "say"\nname = "Samantha"\n');
    expect(await result('config.set', { key: 'voice.engine', value: 'caramel' })).toEqual({
      saved: true,
      applies: 'restart',
      note: 'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".',
    });
    expect(await result('config.set', { key: 'voice.engine', value: 'say' })).toEqual({
      saved: true,
      applies: 'restart',
    });
  });

  it('config.fields says the same of a saved speech engine, for a client that lost the answer to its save', async () => {
    const notes = async () => {
      const { fields } = (await result('config.fields', {})) as { fields: { key: string; note?: string }[] };
      return fields.flatMap((f) => (f.note ? [[f.key, f.note]] : []));
    };
    writeFileSync(configPath(), '[voice]\nengine = "caramel"\nname = "Samantha"\n');
    expect(await notes()).toEqual([
      [
        'voice.engine',
        'The saved voice name, "Samantha", can\'t be used with caramel: quail will use "caramel-2-female".',
      ],
    ]);
    writeFileSync(configPath(), '[voice]\nengine = "say"\nname = "Samantha"\n');
    expect(await notes()).toEqual([]);
    // Wrong whatever the engine is, so the engine is not what puts it out of use.
    writeFileSync(configPath(), 'maxSteps = "many"\n[voice]\nengine = "caramel"\n');
    expect(await notes()).toEqual([]);
  });

  it('config.set names the line that keeps config.toml from being read, not its value, and saves once it is gone', async () => {
    const text = 'OPENROUTER_API_KEY=sk-or-v1-0123456789abcdef\nmaxSteps = 30\n';
    writeFileSync(configPath(), text);
    const r = await call('config.set', { key: 'maxSteps', value: 40 });
    const message = r.ok ? '' : r.error.message;
    expect(message).toMatch(/because of line 1: `OPENROUTER_API_KEY=…` is shell syntax, .* remove the line/);
    expect(message).not.toContain('sk-or');
    expect(readFileSync(configPath(), 'utf8')).toBe(text);
    writeFileSync(configPath(), 'maxSteps = 30\n');
    await result('config.set', { key: 'maxSteps', value: 40 });
    expect(readFileSync(configPath(), 'utf8')).toBe('maxSteps = 40\n');
  });

  /** What the settings page shows for `key` when it is opened now. */
  const shown = async (key: string) =>
    ((await result('config.fields', {})).fields as { key: string; value: unknown }[]).find((f) => f.key === key)?.value;

  it('shows a saved restart setting on the next visit, and leaves the running config as it was', async () => {
    const before = structuredClone(ctx.config);
    expect(await shown('checkpoints')).toBe(true);
    await result('config.set', { key: 'checkpoints', value: false });
    await result('config.set', { key: 'userName', value: 'Zed' });
    expect(await shown('checkpoints')).toBe(false);
    expect(await shown('userName')).toBe('Zed');
    // The running conversation's prompt prefix is built from this config, so the value waits for the next start.
    expect(ctx.config).toEqual(before);
    await result('config.set', { key: 'checkpoints', value: true });
    expect(await shown('checkpoints')).toBe(true);
  });

  it('shows a setting that applies now as this engine runs with it, whatever the file says', async () => {
    writeFileSync(configPath(), '[voice]\nspeak = false\n');
    ctx.config.voice.speak = true;
    expect(await shown('voice.speak')).toBe(true);
  });

  it('shows the running values while config.toml cannot be read', async () => {
    writeFileSync(configPath(), 'checkpoints = \n');
    ctx.config.checkpoints = false;
    expect(await shown('checkpoints')).toBe(false);
  });

  it('keeps talking to the providers it started with after the local port is changed and the page is opened', async () => {
    ctx.operator = true;
    setProviders({ local: localProvider(9) });
    await result('config.set', { key: 'local.port', value: 8090 });
    expect(await shown('local.port')).toBe(8090);
    expect(remoteModel('local/any')?.baseUrl).toBe(localBaseUrl(9));
    setProviders(DEFAULT_PROVIDERS);
  });

  it('config.set refuses local.models and the other machine settings', async () => {
    for (const key of ['local.models', 'images.local', 'images.server', 'images.model', 'sandbox', 'autoApprove']) {
      const r = await call('config.set', { key, value: key.includes('.') ? '/tmp' : true });
      expect(r.ok === false && r.error.code, key).toBe('untrusted');
    }
    // Where the owner's mail goes out, also for one who confirmed that it is them.
    ctx.surface = () => 'passkey';
    const mail = await call('config.set', { key: 'mail.smtp', value: 'smtp.example.com:465' });
    expect(mail.ok === false && mail.error.code).toBe('untrusted');
    const unknown = await call('config.set', { key: 'nope', value: 1 });
    expect(unknown.ok === false && unknown.error.code).toBe('invalid');
    const bad = await call('config.set', { key: 'maxSteps', value: 'many' });
    expect(bad.ok === false && bad.error.code).toBe('invalid');
    const spaced = await call('config.set', { key: 'models.code', value: 'bad model name' });
    expect(spaced.ok === false && spaced.error.message).toContain('A model name has no spaces.');
  });

  it('config.set takes a passkey check for what the assistant does, reads and lets out, and none to stop it', async () => {
    // Every row of the settings page is in test/engine-assistant.test.ts.
    const settings = [
      ['assistant.on', true],
      ['sources.mail', true],
      ['share.mail', true],
      ['models.assistant', 'openrouter/some/model'],
    ] as const;
    ctx.hasAssistant = true;
    for (const surface of ['web', 'phone'] as const) {
      ctx.surface = () => surface;
      for (const [key, value] of settings)
        expect(await call('config.set', { key, value }), key).toEqual({
          ok: false,
          error: { code: 'needsPasskey', message: 'Confirm it is you, to change what quail may do.' },
        });
      expect(await result('config.set', { key: 'share.mail', value: false })).toMatchObject({ saved: true });
    }
    ctx.surface = () => 'passkey';
    for (const [key, value] of settings)
      expect(await result('config.set', { key, value }), key).toMatchObject({ saved: true });
  });

  it('takes "off" without a passkey for a switch alone: no other setting is changed by it', async () => {
    ctx.hasAssistant = true;
    const others = CONFIG_FIELDS.filter((f) => NEEDS_STRONG.test(f.key) && f.kind !== 'bool');
    expect(others.map((f) => f.key)).toContain('assistant.quietHours');
    for (const { key } of others) expect((await call('config.set', { key, value: false })).ok, key).toBe(false);
    expect(existsSync(configPath())).toBe(false);
  });

  it('knows the settings of live voice and recall before there are any', async () => {
    for (const key of ['recall.on', 'live.transport', 'live.model', 'live.speakerCheck', 'assistant.anything'])
      expect(NEEDS_STRONG.test(key), key).toBe(true);
    for (const key of ['live.voice', 'live.wakeWord', 'models.chat', 'ui.notify', 'my.assistant.on'])
      expect(NEEDS_STRONG.test(key), key).toBe(false);

    const field = { section: 'Live voice', label: '', help: '', kind: 'bool', applies: 'now' } as const;
    const there = CONFIG_FIELDS.length;
    CONFIG_FIELDS.push({ ...field, key: 'live.speakerCheck' }, { ...field, key: 'live.wakeWord' });
    try {
      // Whose voice it is: with this off, anybody's would do. So it is no switch to turn off without a passkey.
      const check = await call('config.set', { key: 'live.speakerCheck', value: false });
      expect(check.ok === false && check.error.code).toBe('needsPasskey');
      ctx.surface = () => 'passkey';
      const wakeWord = await call('config.set', { key: 'live.wakeWord', value: false });
      expect(wakeWord.ok === false && wakeWord.error.code).toBe('untrusted');
    } finally {
      CONFIG_FIELDS.length = there;
    }
  });

  const editable = async (key: string) =>
    ((await result('config.fields', {})).fields as { key: string; editable: boolean }[]).find((f) => f.key === key)
      ?.editable;

  it('config.fields lets a browser change what takes a passkey check, and not the mail account', async () => {
    for (const key of ['assistant.on', 'sources.mail', 'share.mail', 'models.assistant'])
      expect(await editable(key), key).toBe(true);
    expect(await editable('mail.smtp')).toBe(false);
  });

  it('an operator client may set autoApprove and local.port; a browser client still may not', async () => {
    for (const [key, value] of [
      ['autoApprove', true],
      ['local.port', 8090],
    ] as const) {
      const refused = await call('config.set', { key, value });
      expect(refused.ok === false && refused.error, key).toEqual({
        code: 'untrusted',
        message: `${key} can only be changed in config.toml on the machine quail runs on.`,
      });
      expect(await editable(key), key).toBe(false);
    }

    ctx.operator = true;
    expect(await result('config.set', { key: 'autoApprove', value: true })).toMatchObject({ saved: true });
    expect(await result('config.set', { key: 'local.port', value: 8090 })).toMatchObject({ saved: true });
    expect(readFileSync(configPath(), 'utf8')).toMatch(/autoApprove = true/);
    expect(await editable('autoApprove')).toBe(true);
    expect(await editable('local.port')).toBe(true);
  });
});

describe('diagnostics', () => {
  it('runs the doctor and reads stats', async () => {
    ctx.doctor = async () => [{ name: 'Node', status: 'ok', detail: '22' } as never];
    const doctor = await result('doctor.run', {});
    expect(String(doctor.markdown)).toMatch(/Node/);
    expect(await result('stats.get', { days: 3 })).toEqual({ days: 3, models: [] });
  });
});

describe('models.list', () => {
  const CATALOGUE = {
    data: [
      { id: 'qwen/qwen3-coder', context_length: 262_000, pricing: { prompt: '0.0000002', completion: '0.0000006' } },
    ],
  };

  beforeEach(() => {
    // A key exported in the shell must not add a provider; nothing of the developer's llama-server is asked.
    for (const key of ['OPENROUTER_API_KEY', 'NVIDIA_API_KEY', 'NOUS_API_KEY']) vi.stubEnv(key, '');
    ctx.config.local = { ...ctx.config.local, port: 1, models: join(tmpdir(), 'quail-no-such-models'), start: false };
    ctx.config.providers = { ...ctx.config.providers, local: localProvider(1) };
    setProviders(ctx.config.providers);
    ctx.catalogFetch = (async () => new Response(JSON.stringify(CATALOGUE), { status: 200 })) as typeof fetch;
  });
  afterEach(() => setProviders(DEFAULT_PROVIDERS));

  it('answers with each model the engine can run, its lab, where it runs and what it costs', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    const { models, defaults } = await result('models.list', {});
    expect(models).toEqual([
      { id: 'small', label: 'small', lab: 'unknown', location: 'local', cost: 'free', detail: '0.0 GB' },
      { id: 'big', label: 'big', lab: 'unknown', location: 'local', cost: 'free', detail: '0.0 GB' },
      {
        id: 'openrouter/nousresearch/hermes-4-405b',
        label: 'openrouter/nousresearch/hermes-4-405b',
        lab: 'nousresearch',
        location: 'remote',
        cost: 'unknown',
      },
      {
        id: 'openrouter/qwen/qwen3-coder',
        label: 'openrouter/qwen/qwen3-coder',
        lab: 'qwen',
        location: 'remote',
        cost: { prompt: 0.2, completion: 0.6 },
        detail: '262k ctx · chat only (no tools)',
      },
    ]);
    // The model each mode opens on, for a picker's default.
    expect(defaults).toEqual({ code: 'small', work: 'small', chat: 'small', ask: 'small' });
  });

  it('says the list is incomplete when a catalogue could not be read, and leaves the mark out otherwise', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    expect(await result('models.list', {})).not.toHaveProperty('incomplete');
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-data-')));
    ctx.catalogFetch = (async () => new Response('no', { status: 503 })) as typeof fetch;
    const reply = await result('models.list', {});
    expect(reply.incomplete).toBe(true);
    // Only the mark: the reply names no host and carries no error text.
    expect(Object.keys(reply).sort()).toEqual(['defaults', 'incomplete', 'models']);
  });

  it('lists only hosted models when the engine has none of its own (the cloud engine)', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-test');
    ctx.config.host = 'http://127.0.0.1:1';
    const models = (await result('models.list', {})).models as { location: string }[];
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.location === 'remote')).toBe(true);
  });
});

describe('files.complete', () => {
  it('completes paths in the session folder', async () => {
    mkdirSync(join(project, 'src'));
    writeFileSync(join(project, 'src', 'main.ts'), '');
    writeFileSync(join(project, 'README.md'), '');
    const r = await result('files.complete', { sessionId: 'live1', prefix: 'sr' });
    expect(r.paths).toEqual(expect.arrayContaining(['src/', 'src/main.ts']));
    expect(r.paths).not.toContain('README.md');
  });

  it("never returns a path outside the session's cwd", async () => {
    for (const prefix of ['../', '/etc/', '..', 'src/../../']) {
      const r = await result('files.complete', { sessionId: 'live1', prefix });
      expect(r.paths, prefix).toEqual([]);
    }
    const other = await call('files.complete', { sessionId: 'not-mine', prefix: '' });
    expect(other.ok === false && other.error.code).toBe('notFound');
  });
});

describe('projects', () => {
  it('lists cloned projects, refuses a URL that is not https, and keeps a project a conversation uses', async () => {
    const projects = join(mkdtempSync(join(tmpdir(), 'quail-data-ws-')), 'projects');
    vi.stubEnv('QUAIL_PROJECTS_DIR', projects);
    mkdirSync(join(projects, 'site'), { recursive: true });
    expect(((await result('projects.list')).projects as { name: string }[]).map((p) => p.name)).toEqual(['site']);
    const ssh = await call('projects.clone', { url: 'git@github.com:me/x.git' });
    expect(ssh.ok === false && ssh.error.code).toBe('invalid');
    ctx.liveCwds = () => [realpathSync(join(projects, 'site'))];
    const busy = await call('projects.remove', { name: 'site' });
    expect(busy.ok === false && busy.error.code).toBe('busy');
    ctx.liveCwds = () => [];
    expect(await result('projects.remove', { name: 'site' })).toEqual({ removed: true });
  });
});

describe('when projects.list says a project was last used', () => {
  let projects = '';
  const rows = async () =>
    Object.fromEntries(((await result('projects.list')).projects as ProjectRow[]).map((p) => [p.name, p]));

  beforeEach(() => {
    projects = join(realpathSync(mkdtempSync(join(tmpdir(), 'quail-data-ws-'))), 'projects');
    vi.stubEnv('QUAIL_PROJECTS_DIR', projects);
    for (const name of ['app', 'site']) mkdirSync(join(projects, name), { recursive: true });
  });

  it('is the time of its newest conversation in any mode, with the mode of its newest code or work one', async () => {
    const site = join(projects, 'site');
    saveIn(site, 'u-code', 1000, 'code');
    saveIn(site, 'u-work', 2000, 'work');
    saveIn(site, 'u-chat', 3000, 'chat');
    saveIn(join(site, 'src'), 'u-below', 9000, 'code');
    expect((await rows()).site).toMatchObject({ used: 3000, mode: 'work' });
    saveIn(site, 'u-code', 4000, 'code');
    expect((await rows()).site).toMatchObject({ used: 4000, mode: 'code' });
  });

  it('is left out for a project with no conversation, and its mode for one with neither code nor work', async () => {
    saveIn(join(projects, 'app'), 'u-chat', 3000, 'chat');
    const { app, site } = await rows();
    expect(app.used).toBe(3000);
    expect(app).not.toHaveProperty('mode');
    expect(site).not.toHaveProperty('used');
    expect(site).not.toHaveProperty('mode');
  });

  it('goes by the same paths as its card: also the real one, when the projects folder is a symlink', async () => {
    const link = `${projects}-link`;
    symlinkSync(projects, link);
    vi.stubEnv('QUAIL_PROJECTS_DIR', link);
    saveIn(join(projects, 'site'), 'u-real', 1000, 'work');
    const { site } = await rows();
    expect(site).toMatchObject({ path: join(link, 'site'), used: 1000, mode: 'work' });
    const [card] = (await result('projects.glance', { paths: [site.path] })).projects as ProjectGlance[];
    expect(card.conversations.map((c) => c.updated)).toEqual([site.used]);
  });
});

describe('projects.pin', () => {
  let projects = '';
  const listed = async () => (await result('projects.list')).projects as ProjectRow[];
  const pinnedAt = async (name: string) => (await listed()).find((p) => p.name === name)?.pinnedAt;

  beforeEach(() => {
    projects = join(mkdtempSync(join(tmpdir(), 'quail-data-ws-')), 'projects');
    vi.stubEnv('QUAIL_PROJECTS_DIR', projects);
    for (const name of ['app', 'site']) mkdirSync(join(projects, name), { recursive: true });
  });

  it('pins a project, which keeps the time it was first pinned, and unpins it', async () => {
    const before = Date.now();
    expect(await result('projects.pin', { name: 'site', pinned: true })).toEqual({ pinned: true });
    const at = await pinnedAt('site');
    expect(at).toBeGreaterThanOrEqual(before);
    expect((await listed()).find((p) => p.name === 'app')).not.toHaveProperty('pinnedAt');
    vi.spyOn(Date, 'now').mockReturnValue(before + 60_000);
    // A second window that pins it too leaves it where it was.
    await result('projects.pin', { name: 'site', pinned: true });
    vi.mocked(Date.now).mockRestore();
    expect(await pinnedAt('site')).toBe(at);
    expect(await result('projects.pin', { name: 'site', pinned: false })).toEqual({ pinned: false });
    expect((await listed()).find((p) => p.name === 'site')).not.toHaveProperty('pinnedAt');
  });

  it('finds no project under a name that is none of the listed ones', async () => {
    symlinkSync(project, join(projects, 'link'));
    writeFileSync(join(projects, 'file'), '');
    for (const name of ['gone', '..', '../projects/site', 'Site', 'link', 'file']) {
      const refused = await call('projects.pin', { name, pinned: true });
      expect(refused, name).toEqual({
        ok: false,
        error: { code: 'notFound', message: `There is no project called ${name}.` },
      });
    }
    expect((await listed()).filter((p) => p.pinnedAt !== undefined)).toEqual([]);
  });

  it('goes with the project: a new clone under the name of a removed one is not pinned', async () => {
    await result('projects.pin', { name: 'site', pinned: true });
    ctx.liveCwds = () => [realpathSync(join(projects, 'site'))];
    expect((await call('projects.remove', { name: 'site' })).ok).toBe(false);
    expect(await pinnedAt('site')).toBeDefined();
    ctx.liveCwds = () => [];
    await result('projects.remove', { name: 'site' });
    mkdirSync(join(projects, 'site'));
    expect(await pinnedAt('site')).toBeUndefined();
  });
});

describe('projects.egg', () => {
  const EGG = { shell: 'sky', marks: 'navy', pattern: 'bands', seed: 7 };
  let projects = '';
  const row = async (name: string) =>
    ((await result('projects.list')).projects as ProjectRow[]).find((p) => p.name === name);

  beforeEach(() => {
    projects = join(mkdtempSync(join(tmpdir(), 'quail-data-ws-')), 'projects');
    vi.stubEnv('QUAIL_PROJECTS_DIR', projects);
    for (const name of ['app', 'site']) mkdirSync(join(projects, name), { recursive: true });
  });

  it('gives a project an egg, then another, and with null the one of its name again', async () => {
    expect(await row('site')).not.toHaveProperty('egg');
    expect(await result('projects.egg', { name: 'site', egg: EGG })).toEqual({ egg: EGG });
    expect((await row('site'))?.egg).toEqual(EGG);
    expect(await row('app')).not.toHaveProperty('egg');
    await result('projects.egg', { name: 'site', egg: { ...EGG, shell: 'rose' } });
    expect((await row('site'))?.egg).toEqual({ ...EGG, shell: 'rose' });
    expect(await result('projects.egg', { name: 'site', egg: null })).toEqual({ egg: null });
    expect(await row('site')).not.toHaveProperty('egg');
  });

  it('finds no project under a name that is none of the listed ones, and saves nothing', async () => {
    for (const name of ['gone', '..', 'Site'])
      expect(await call('projects.egg', { name, egg: EGG }), name).toEqual({
        ok: false,
        error: { code: 'notFound', message: `There is no project called ${name}.` },
      });
    expect(store.projectEggs().size).toBe(0);
  });

  it('goes with the project, and one that was saved damaged is as none', async () => {
    await result('projects.egg', { name: 'site', egg: EGG });
    await result('projects.remove', { name: 'site' });
    mkdirSync(join(projects, 'site'));
    expect(await row('site')).not.toHaveProperty('egg');
    const save = store.getDb().prepare('INSERT OR REPLACE INTO project_eggs (name, look) VALUES (?, ?)');
    for (const look of ['{', 'null', JSON.stringify({ ...EGG, shell: 'opal' })]) {
      save.run('app', look);
      expect(await row('app'), look).not.toHaveProperty('egg');
    }
  });
});

describe('projects.glance', () => {
  const glances = async (...paths: string[]) =>
    (await result('projects.glance', { paths })).projects as ProjectGlance[];
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'pipe' });
  /** A new folder on the branch main, with one file git doesn't know yet. */
  const repository = () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'quail-data-repo-')));
    git(dir, 'init', '-q', '-b', 'main');
    writeFileSync(join(dir, 'new.txt'), '');
    return dir;
  };
  const ids = (glance: ProjectGlance) => glance.conversations.map((c) => c.id);

  beforeEach(() => {
    ctx.usableFolder = (folder) => realpathSync(folder);
  });

  it('answers for each folder in the order asked, with its branch and its changed files', async () => {
    const [one, two] = [repository(), repository()];
    git(two, 'switch', '-q', '-c', 'cards');
    git(two, 'add', '.');
    git(two, 'commit', '-q', '-m', 'first');
    const nothing = { total: 0, conversations: [] };
    expect(await glances(two, project, one, two)).toEqual([
      { path: two, git: { branch: 'cards', changed: 0 }, ...nothing },
      { path: project, ...nothing },
      { path: one, git: { branch: 'main', changed: 1 }, ...nothing },
      { path: two, git: { branch: 'cards', changed: 0 }, ...nothing },
    ]);
  });

  it('has the three newest conversations of that very folder, in any mode, and how many there are', async () => {
    saveIn(project, 'g-1', 1000);
    saveIn(project, 'g-4', 4000, 'chat');
    saveIn(project, 'g-2', 2000, 'work');
    saveIn(project, 'g-3', 3000);
    saveIn(join(project, 'src'), 'g-below', 9000);
    saveIn(`${project}-2`, 'g-beside', 9000);
    // A pin says where it stands among all the conversations, not which are the latest here.
    store.pinSession('g-1', true);
    const [glance] = await glances(project);
    expect(glance.total).toBe(4);
    expect(ids(glance)).toEqual(['g-4', 'g-3', 'g-2']);
  });

  it('sends each conversation as the list of them does: described, pinned, and with what waits in it', async () => {
    saveIn(project, 'g-plain', 1000);
    saveIn(project, 'g-pinned', 2000);
    store.pinSession('g-pinned', true);
    const queue = JSON.stringify([{ id: 'q1', text: 'and then this' }]);
    store.getDb().prepare('UPDATE sessions SET queued = ? WHERE id = ?').run(queue, 'g-plain');
    const [glance] = await glances(project);
    const rows = (await result('sessions.list', {})).sessions;
    expect(glance.conversations).toEqual(rows);
    expect(glance.conversations[0]).toMatchObject({ id: 'g-pinned', pinnedAt: expect.any(Number) });
    expect(glance.conversations[1]).toMatchObject({ id: 'g-plain', waiting: 1, description: expect.any(String) });
  });

  it("finds a conversation saved under the folder's real path by a symlink to it, and counts it once", async () => {
    const link = join(mkdtempSync(join(tmpdir(), 'quail-data-link-')), 'link');
    symlinkSync(project, link);
    saveIn(project, 'g-real', 1000);
    saveIn(link, 'g-link', 2000);
    const [byLink, byName, bySlash] = await glances(link, project, `${project}/`);
    expect([byLink.path, byLink.total, ids(byLink)]).toEqual([link, 2, ['g-link', 'g-real']]);
    expect([byName.total, ids(byName)]).toEqual([1, ['g-real']]);
    expect([bySlash.total, ids(bySlash)]).toEqual([1, ['g-real']]);
  });

  it('still has the conversations of a folder that is gone, or that quail may not use, and asks git nothing', async () => {
    const [gone, outside, inside] = [repository(), repository(), repository()];
    saveIn(gone, 'g-gone', 1000);
    saveIn(outside, 'g-outside', 1000);
    rmSync(gone, { recursive: true });
    ctx.usableFolder = (folder) => (folder === inside ? folder : undefined);
    const [first, second, third] = await glances(gone, outside, inside);
    expect(first).toMatchObject({ total: 1, conversations: [{ id: 'g-gone' }] });
    expect(second).toMatchObject({ total: 1, conversations: [{ id: 'g-outside' }] });
    expect(first).not.toHaveProperty('git');
    expect(second).not.toHaveProperty('git');
    expect(third.git).toEqual({ branch: 'main', changed: 1 });
  });

  it('asks git nothing when nobody says which folders quail may use', async () => {
    delete ctx.usableFolder;
    expect(await glances(repository())).toEqual([{ path: expect.any(String), total: 0, conversations: [] }]);
  });

  it('asks git about the very folder that quail may use, wherever a link to it leads by then', async () => {
    const [judged, other] = [repository(), repository()];
    git(other, 'switch', '-q', '-c', 'other');
    const link = join(mkdtempSync(join(tmpdir(), 'quail-data-link-')), 'link');
    symlinkSync(judged, link);
    ctx.usableFolder = (folder) => {
      const real = realpathSync(folder);
      rmSync(link);
      symlinkSync(other, link);
      return real;
    };
    expect((await glances(link))[0]).toMatchObject({ path: link, git: { branch: 'main', changed: 1 } });
  });

  it('answers after four seconds however many folders git is stuck in, and so does the list of projects', async () => {
    const projects = join(mkdtempSync(join(tmpdir(), 'quail-data-ws-')), 'projects');
    vi.stubEnv('QUAIL_PROJECTS_DIR', projects);
    // Two seconds for each four: ten in all, for the cards and for the clones alike.
    const stuck = Array.from({ length: 20 }, repository);
    const clones = Array.from({ length: 20 }, (_, i) => join(projects, `site-${i + 10}`));
    for (const dir of clones) {
      mkdirSync(dir, { recursive: true });
      git(dir, 'init', '-q', '-b', 'main');
    }
    for (const dir of [...stuck, ...clones]) execFileSync('mkfifo', [join(dir, '.gitignore')]);
    saveIn(stuck[19], 'g-last', 1000);
    const started = Date.now();
    const [cards, listed] = await Promise.all([glances(...stuck), result('projects.list')]);
    // Four seconds, and room for a loaded machine.
    expect(Date.now() - started).toBeLessThan(8000);
    expect(cards.filter((card) => card.git)).toEqual([]);
    expect(cards[19]).toMatchObject({ total: 1, conversations: [{ id: 'g-last' }] });
    expect(listed.projects).toMatchObject(clones.map((path) => ({ path, branch: '?', dirty: false })));
  }, 20_000);

  it('answers without a line for a folder git is stuck in, two seconds later at most', async () => {
    const [stuck, fine] = [repository(), repository()];
    saveIn(stuck, 'g-stuck', 1000);
    // git waits for someone to write to it.
    execFileSync('mkfifo', [join(stuck, '.gitignore')]);
    const started = Date.now();
    const [first, second] = await glances(stuck, fine);
    // Two seconds, and room for a loaded machine.
    expect(Date.now() - started).toBeLessThan(8000);
    expect(first).toEqual({ path: stuck, total: 1, conversations: [expect.objectContaining({ id: 'g-stuck' })] });
    expect(second.git).toEqual({ branch: 'main', changed: 1 });
  });
});

describe('the list of one folder', () => {
  const listed = async (params: Record<string, unknown>) =>
    ((await result('sessions.list', params)).sessions as { id: string }[]).map((s) => s.id);
  const totalOf = async (folder: string) =>
    ((await result('projects.glance', { paths: [folder] })).projects as ProjectGlance[])[0].total;

  it('has all of its conversations, however many newer ones there are elsewhere: as many as its card says', async () => {
    store.inTransaction(() => {
      for (let i = 0; i < 205; i++) saveIn('/elsewhere', `e-${i}`, 10_000 + i);
      for (let i = 0; i < 5; i++) saveIn(project, `p-${i}`, 1000 + i);
      saveIn(join(project, 'src'), 'p-below', 20_000);
      saveIn(`${project}-2`, 'p-beside', 20_001);
    });
    expect((await listed({ limit: 200 })).filter((id) => id.startsWith('p-'))).toEqual(['p-beside', 'p-below']);
    const ids = await listed({ folder: project, limit: 200 });
    expect(ids).toEqual(['p-4', 'p-3', 'p-2', 'p-1', 'p-0']);
    expect(await totalOf(project)).toBe(ids.length);
    expect(await listed({ folder: join(project, 'gone') })).toEqual([]);
  });

  it("finds those saved under the folder's real path by a symlink to it, as the card does", async () => {
    const link = join(mkdtempSync(join(tmpdir(), 'quail-data-link-')), 'link');
    symlinkSync(project, link);
    saveIn(project, 'p-real', 1000);
    saveIn(link, 'p-link', 2000);
    for (const [folder, ids] of [
      [link, ['p-link', 'p-real']],
      [project, ['p-real']],
      [`${project}/`, ['p-real']],
    ] as const) {
      expect(await listed({ folder }), folder).toEqual(ids);
      expect(await totalOf(folder), folder).toBe(ids.length);
    }
  });

  it('puts its own pinned ones first, and keeps to the limit and the mode', async () => {
    for (let i = 0; i < 5; i++) saveIn(project, `p-${i}`, 1000 + i, i % 2 ? 'chat' : 'code');
    saveIn('/elsewhere', 'e-pinned', 9000);
    for (const id of ['p-0', 'e-pinned']) store.pinSession(id, true);
    expect(await listed({ folder: project })).toEqual(['p-0', 'p-4', 'p-3', 'p-2', 'p-1']);
    expect(await listed({ folder: project, limit: 3 })).toEqual(['p-0', 'p-4', 'p-3']);
    expect(await listed({ folder: project, mode: 'chat' })).toEqual(['p-3', 'p-1']);
  });

  it('has the conversation the page has open however old it is, but not one of another folder', async () => {
    for (let i = 0; i < 5; i++) saveIn(project, `p-${i}`, 1000 + i);
    saveIn('/elsewhere', 'e-open', 9000);
    expect(await listed({ folder: project, limit: 2, include: 'p-0' })).toEqual(['p-4', 'p-0']);
    expect(await listed({ folder: project, include: 'e-open' })).toEqual(['p-4', 'p-3', 'p-2', 'p-1', 'p-0']);
  });

  it('is searched before the limit cuts it, in the messages and in the titles alone', async () => {
    for (let i = 0; i < 25; i++) saveIn('/elsewhere', `trip ${i}`, 9000 + i);
    saveIn(project, 'trip home', 1000);
    saveIn(project, 'p-other', 2000);
    for (const more of [{}, { titles: true }]) {
      expect(await listed({ query: 'trip', limit: 5, ...more })).not.toContain('trip home');
      expect(await listed({ folder: project, query: 'trip', limit: 5, ...more })).toEqual(['trip home']);
    }
    expect(await listed({ folder: project, query: 'about trip', limit: 5 })).toEqual(['trip home']);
  });
});

describe('projects.clone failures', () => {
  it('says why git failed, not the command line', async () => {
    vi.stubEnv('QUAIL_PROJECTS_DIR', join(mkdtempSync(join(tmpdir(), 'quail-data-ws-')), 'projects'));
    // Nothing listens on port 1: git fails at once.
    const reply = await call('projects.clone', { url: 'https://127.0.0.1:1/repo.git' });
    const message = reply.ok ? '' : reply.error.message;
    expect(message).toMatch(/fatal:/);
    expect(message).not.toContain('protocol.allow=never');
  });
});

describe('through the hub', () => {
  it('serves a data method to a client', async () => {
    const hub = new SessionHub({ config: testConfig(), roots: [project] });
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) });
    await conn.handle({ kind: 'request', requestId: 'r1', method: 'sessions.list', params: {} } as RequestFrame);
    expect(frames[0]).toMatchObject({ kind: 'reply', requestId: 'r1', ok: true, result: { sessions: [] } });
    await hub.closeAll();
  });

  it('trusts a client with machine settings only when its transport attached it as the operator', async () => {
    const hub = new SessionHub({ config: testConfig(), roots: [project] });
    const setAutoApprove = async (conn: HubConnection, frames: Frame[]) => {
      const frame = {
        kind: 'request',
        requestId: 'set',
        method: 'config.set',
        params: { key: 'autoApprove', value: true },
      };
      await conn.handle(frame as RequestFrame);
      return frames.at(-1);
    };
    const browser: Frame[] = [];
    expect(await setAutoApprove(hub.attach({ send: (f) => browser.push(f) }), browser)).toMatchObject({
      ok: false,
      error: { code: 'untrusted' },
    });
    const app: Frame[] = [];
    const operator = hub.attach({ send: (f) => app.push(f) }, { operator: true });
    expect(await setAutoApprove(operator, app)).toMatchObject({ ok: true, result: { saved: true } });
    await hub.closeAll();
  });
});
