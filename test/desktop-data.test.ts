import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type DataContext, serveData } from '../src/desktop/data';
import { type HubConnection, SessionHub } from '../src/desktop/hub';
import { decodeFrame, type Frame } from '../src/desktop/protocol/frames';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { storeEpisode } from '../src/memory/episodes';
import { configPath } from '../src/paths';
import * as store from '../src/store/db';
import { addRecord, supersedeRecord } from '../src/store/memory';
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
  ctx = { config: testConfig(), cwdOf: (id) => (id === 'live1' ? project : undefined), isLive: (id) => id === 'live1' };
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

describe('sessions', () => {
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
      message: "That conversation's saved messages are damaged and cannot be read.",
    });
    // Messages that parse but are not a list of messages are damaged too.
    saveSession('s-shape', 'Wrong shape');
    store.getDb().prepare(`UPDATE sessions SET messages = '{"role":"user"}' WHERE id = 's-shape'`).run();
    const shape = await call('sessions.inspect', { sessionId: 's-shape' });
    expect(shape.ok === false && shape.error.message).toBe(
      "That conversation's saved messages are damaged and cannot be read.",
    );
    // A message with no text is passed over, and the rest is still shown.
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
    expect(await result('sessions.inspect', { sessionId: 's-null' })).toMatchObject({
      messages: 1,
      first: 'What is left?',
    });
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

  it('memory.undo restores the superseded fact', async () => {
    const old = addRecord({ text: 'Works at Acme.', kind: 'fact', source: 'user' });
    supersedeRecord(old.uid, { text: 'Works at Globex.', kind: 'fact', source: 'auto' });
    const undone = await result('memory.undo', {});
    expect(String(undone.notice)).toMatch(/Undid/);
    const texts = ((await result('memory.list', {})).memories as { text: string }[]).map((m) => m.text);
    expect(texts).toEqual(['Works at Acme.']);
  });

  it('adds a fact, lists people and episodes, and shows the profile', async () => {
    const added = await result('memory.add', { text: 'My sister is Ana.' });
    expect((added.memory as { text: string }).text).toBe('My sister is Ana.');
    expect(await result('memory.people', {})).toEqual({ people: expect.any(Array) });
    expect(await result('episodes.list', {})).toEqual({ episodes: [] });
    expect(await result('memory.profile', {})).toEqual({ profile: null });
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

  it('config.set refuses local.models and the other machine settings', async () => {
    for (const key of ['local.models', 'sandbox', 'autoApprove']) {
      const r = await call('config.set', { key, value: key === 'local.models' ? '/tmp' : true });
      expect(r.ok === false && r.error.code, key).toBe('untrusted');
    }
    const unknown = await call('config.set', { key: 'nope', value: 1 });
    expect(unknown.ok === false && unknown.error.code).toBe('invalid');
    const bad = await call('config.set', { key: 'maxSteps', value: 'many' });
    expect(bad.ok === false && bad.error.code).toBe('invalid');
  });

  it('an operator client may set autoApprove and local.port; a browser client still may not', async () => {
    const editable = async (key: string) =>
      ((await result('config.fields', {})).fields as { key: string; editable: boolean }[]).find((f) => f.key === key)
        ?.editable;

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
