import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { type DataContext, serveData } from '../src/engine/data';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { type CommandHost, runCommand } from '../src/interaction/slash';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { captureScheduled, flushAllCaptures } from '../src/memory/capture';
import { forgetUses } from '../src/models/inuse';
import { noteLoadedAgain } from '../src/models/unloading';
import * as store from '../src/store/db';
import { activeRecords } from '../src/store/memory';
import { FakeOllama, held } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/** Unload, as each client may ask for it: models.unload (1.30) and /unload. What it does is unload.test.ts's. */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const DONE = 'Ornith 35B is unloaded. Your next message loads it again.';
const llama = new FakeOpenAI('llama');
const ollama = new FakeOllama();
let root: string;
let config: Config;
let requests = 0;

beforeAll(() => Promise.all([llama.start(), ollama.start()]));
afterAll(() => {
  llama.close();
  ollama.close();
});
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-unload-hub-')));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('QUAIL_DATA_DIR', join(root, 'data'));
  vi.stubEnv('QUAIL_DB', join(root, 'data', 't.db'));
  vi.stubEnv('OLLAMA_HOST', '');
  store.closeDb();
  forgetUses();
  const port = Number(new URL(llama.base).port);
  llama.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded' }];
  const names = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'local/ornith-35b-gguf']));
  config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    models: { ...names, embed: '' } as Config['models'],
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
  };
  config.local = { ...config.local, port, start: false, slotCache: false };
  config.providers = { ...config.providers, local: localProvider(port) };
  setProviders(config.providers);
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  llama.routerModels = undefined;
  ollama.reset();
  vi.unstubAllEnvs();
});

describe('models.unload', () => {
  /** What the engine answers one client, through the protocol's own decoder. */
  async function ask(client: Pick<DataContext, 'operator'>, params: object = {}) {
    const line = JSON.stringify({ kind: 'request', requestId: `r${++requests}`, method: 'models.unload', params });
    const decoded = decodeFrame(line);
    if (!decoded.ok) return { ok: false as const, error: { code: decoded.code, message: decoded.message } };
    const ctx: DataContext = { config, cwdOf: () => undefined, isLive: () => false, surface: () => 'web', ...client };
    return serveData(ctx, decoded.frame as Parameters<typeof serveData>[1]);
  }

  it('unloads for the app, and says so', async () => {
    expect(await ask({ operator: true })).toEqual({ ok: true, result: { note: DONE } });
    expect(llama.unloads).toEqual(['ornith-35b-gguf']);
  });

  it('is only for the app: a browser is refused, whatever it sends', async () => {
    const message = 'Unload it in the Quail app or the terminal.';
    for (const client of [{}, { operator: false }, { operator: 'yes' as never }])
      expect(await ask(client)).toEqual({ ok: false, error: { code: 'untrusted', message } });
    expect((await ask({}, { operator: true })).ok).toBe(false);
    expect(llama.unloads).toEqual([]);
  });

  it('passes on why the server could not', async () => {
    llama.routerModels = undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/health')) return new Response('{}');
      return new Response('', { status: 500 });
    });
    const refused = await ask({ operator: true });
    vi.restoreAllMocks();
    expect(refused).toMatchObject({ ok: false, error: { code: 'unavailable' } });
  });
});

describe('through the hub', () => {
  let hub: SessionHub;
  beforeEach(() => {
    hub = new SessionHub({ config, roots: [root] });
  });
  afterEach(() => hub.closeAll());

  function client(operator: boolean) {
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) }, { operator });
    const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
    const controllers = (kind: string) => events().filter((f) => f.controller?.kind === kind);
    const notices = () => events().flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : []));
    async function call(method: string, params: Record<string, unknown>) {
      const requestId = `h${++requests}`;
      await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
      return reply;
    }
    async function open() {
      const cwd = join(root, `p${++requests}`);
      mkdirSync(cwd);
      const reply = await call('session.open', { cwd, mode: 'chat' });
      if (!reply.ok) throw new Error(reply.error.message);
      return (reply.result as { sessionId: string }).sessionId;
    }
    async function commands() {
      const reply = await call('command.list', {});
      if (!reply.ok) throw new Error(reply.error.message);
      return (reply.result as { commands: { name: string }[] }).commands.map((c) => c.name);
    }
    return { controllers, notices, call, open, commands };
  }

  it('refuses while a conversation answers, naming it, and does it once the answer is there', async () => {
    const { until, release } = held();
    llama.script = [{ content: 'one', until }];
    const phone = client(false);
    const sessionId = await phone.open();
    await phone.call('turn.submit', { sessionId, text: 'count the quails' });
    await vi.waitFor(() => expect(llama.requests).toHaveLength(1));
    const app = client(true);
    expect(await app.call('models.unload', {})).toMatchObject({
      ok: false,
      error: { code: 'busy', message: expect.stringMatching(/ is using Ornith 35B\. Unload it when that is done/) },
    });
    expect(llama.unloads).toEqual([]);
    release();
    await vi.waitFor(() => expect(phone.controllers('turn.ended')).toHaveLength(1));
    await vi.waitFor(async () => expect(await app.call('models.unload', {})).toMatchObject({ ok: true }));
  });

  it('runs /unload typed in the app', async () => {
    const app = client(true);
    expect(await app.commands()).toContain('/unload');
    const sessionId = await app.open();
    expect(await app.call('command.invoke', { sessionId, line: '/unload' })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(app.notices()).toEqual(['Unloading…', DONE]));
  });

  it('does not offer /unload to a browser, and refuses it when it is typed all the same', async () => {
    const browser = client(false);
    expect(await browser.commands()).not.toContain('/unload');
    const sessionId = await browser.open();
    await browser.call('command.invoke', { sessionId, line: '/unload' });
    await vi.waitFor(() =>
      expect(browser.notices()).toEqual(['Unload the model in the Quail app or the terminal, on the Mac it runs on.']),
    );
    expect(await browser.call('models.unload', {})).toMatchObject({ ok: false, error: { code: 'untrusted' } });
    await browser.call('command.invoke', { sessionId, line: '/help' });
    await vi.waitFor(() => expect(browser.controllers('command.output')).toHaveLength(1));
    expect(JSON.stringify(browser.controllers('command.output'))).not.toContain('/unload');
    expect(llama.unloads).toEqual([]);
  });
});

describe('a conversation that is deleted before its memories are read', () => {
  let hub: SessionHub;
  beforeEach(() => {
    config.memory = { capture: 'auto', remote: '' };
    hub = new SessionHub({ config, roots: [root] });
  });
  afterEach(() => hub.closeAll());

  /** Says something about the owner in a new conversation, and resolves once it is answered. */
  async function told() {
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) }, { operator: true });
    const call = async (method: string, params: Record<string, unknown>) => {
      const requestId = `d${++requests}`;
      await conn.handle({ kind: 'request', requestId, method, params } as RequestFrame);
      return frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    };
    const opened = await call('session.open', { cwd: root, mode: 'chat' });
    const { sessionId } = (opened as unknown as { result: { sessionId: string } }).result;
    llama.script = [{ content: 'Noted.' }];
    await call('turn.submit', { sessionId, text: 'I am a nurse and I live in Leeds.' });
    await vi.waitFor(() => expect(captureScheduled(sessionId)).toBe(true));
    return { sessionId, call };
  }

  it('is never read, whether the model is loaded or was unloaded', async () => {
    for (const isUnloadedFirst of [false, true]) {
      llama.requests = [];
      llama.routerModels = [{ id: 'ornith-35b-gguf', status: 'loaded' }];
      const { sessionId, call } = await told();
      if (isUnloadedFirst) expect(await call('models.unload', {})).toMatchObject({ ok: true });
      expect(await call('sessions.delete', { sessionIds: [sessionId] })).toMatchObject({ ok: true });
      expect(captureScheduled(sessionId)).toBe(false);
      noteLoadedAgain();
      await flushAllCaptures();
      expect(llama.requests).toHaveLength(1);
      expect(activeRecords()).toEqual([]);
    }
  });
});

describe('/unload in the terminal', () => {
  it('unloads, and says so when there is nothing to unload', async () => {
    const said: [string, string | undefined][] = [];
    const host = {
      session: () => ({ config, model: 'local/ornith-35b-gguf' }),
      busy: () => false,
      atThisMachine: true,
      notice: (text: string, tone?: string) => said.push([text, tone]),
    } as unknown as CommandHost;
    await runCommand(host, '/unload');
    await runCommand(host, '/unload');
    // It takes a while, so it says at once that it has begun, and only when there is something to unload.
    expect(said).toEqual([
      ['Unloading…', undefined],
      [DONE, 'ok'],
      ['No model is loaded.', 'ok'],
    ]);
  });
});
