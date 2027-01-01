import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import { configPath } from '../src/paths';
import * as store from '../src/store/db';

/* The Thinking menu of the home page (protocol 1.39): a model's level, read and set before a conversation is open. */

let root: string;
let config: Config;
let hub: SessionHub;
let requests = 0;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'quail-thinking-')));
  vi.stubEnv('QUAIL_CONFIG_DIR', join(root, 'config'));
  vi.stubEnv('QUAIL_DATA_DIR', join(root, 'data'));
  vi.stubEnv('QUAIL_DB', join(root, 'data', 't.db'));
  vi.stubEnv('OLLAMA_HOST', '');
  store.closeDb();
  mkdirSync(join(root, 'config'));
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'local/a'])) as Config['models'];
  config = {
    ...structuredClone(DEFAULTS),
    models,
    think: { ...DEFAULTS.think, chat: false, code: true },
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
  };
  config.local = { ...config.local, port: 1, models: join(root, 'models'), start: false };
  hub = new SessionHub({ config, roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
  store.closeDb();
  vi.unstubAllEnvs();
});

/** What a browser client is answered, through the protocol's own decoder. */
async function ask(method: string, params: Record<string, unknown>) {
  const decoded = decodeFrame(JSON.stringify({ kind: 'request', requestId: `r${++requests}`, method, params }));
  if (!decoded.ok) return { ok: false, error: { code: decoded.code } };
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  await conn.handle(decoded.frame as Extract<Frame, { kind: 'request' }>);
  const reply = frames.find((f) => f.kind === 'reply');
  if (reply?.kind !== 'reply') throw new Error(`no reply for ${method}`);
  return reply;
}

const ALL = ['off', 'low', 'medium', 'high'];
const written = () => (existsSync(configPath()) ? readFileSync(configPath(), 'utf8') : '');

describe('thinking.get', () => {
  it('says the level a new conversation in the mode starts at, and the levels the model takes', async () => {
    expect(await ask('thinking.get', { model: 'local/a', mode: 'chat' })).toMatchObject({
      result: { think: false, thinkLevels: ALL },
    });
    expect(await ask('thinking.get', { model: 'local/a', mode: 'code' })).toMatchObject({ result: { think: 'high' } });
    expect(written()).toBe('');
  });
});

describe('thinking.set', () => {
  it('saves the level for the model, and the next conversation on it opens there in any mode', async () => {
    expect(await ask('thinking.set', { model: 'local/a', mode: 'chat', level: 'low' })).toMatchObject({
      result: { think: 'low', thinkLevels: ALL },
    });
    expect(written()).toMatch(/\[thinking\.models\]\s+"local\/a" = "low"/);
    for (const mode of ['chat', 'code']) {
      expect(await ask('thinking.get', { model: 'local/a', mode })).toMatchObject({ result: { think: 'low' } });
      const opened = await ask('session.open', { cwd: root, mode });
      expect(opened).toMatchObject({ ok: true, result: { think: 'low' } });
    }
  });

  it('refuses a level the model does not take, and saves nothing', async () => {
    expect(await ask('thinking.set', { model: 'gpt-oss:20b', mode: 'chat', level: 'off' })).toMatchObject({
      error: { code: 'invalid', message: 'gpt-oss:20b always thinks: choose low, medium or high' },
    });
    expect(await ask('thinking.set', { model: 'small', mode: 'chat', level: 'low' })).toMatchObject({
      error: { code: 'invalid', message: 'small takes off, on' },
    });
    expect(await ask('thinking.set', { model: 'local/a', mode: 'chat', level: 'extreme' })).toMatchObject({
      ok: false,
    });
    expect(written()).toBe('');
  });

  it('says so when config.toml cannot be written, and keeps the level as it was', async () => {
    writeFileSync(configPath(), 'not toml [');
    expect(await ask('thinking.set', { model: 'local/a', mode: 'chat', level: 'low' })).toMatchObject({
      error: { code: 'invalid' },
    });
    expect(await ask('thinking.get', { model: 'local/a', mode: 'chat' })).toMatchObject({ result: { think: false } });
    expect(written()).toBe('not toml [');
  });
});
