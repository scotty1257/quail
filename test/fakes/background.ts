import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { vi } from 'vitest';
import type { BackgroundHost, BackgroundRun } from '../../src/autonomy/background';
import { type Config, DEFAULTS } from '../../src/config';
import { setProviders } from '../../src/llm/providers';
import { configPath } from '../../src/paths';
import * as store from '../../src/store/assistant';
import type { FakeOpenAI } from '../fake-openai';
import { NO_LOCAL_SERVER, realTempDir, stubHome } from '../helpers';

/** Where a session that quail starts itself lives, for the tests of one: a home, a database and a switched on assistant. */
export function backgroundHome(now = Date.now()): string {
  const home = realTempDir('background-home');
  stubHome(home);
  vi.stubEnv('QUAIL_DB', join(realTempDir('background-db'), 'quail.db'));
  vi.stubEnv('QUAIL_DATA_DIR', join(home, 'data', 'quail'));
  vi.stubEnv('QUAIL_STATE_DIR', join(home, 'state', 'quail'));
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  mkdirSync(join(home, 'data', 'quail'), { recursive: true });
  mkdirSync(dirname(configPath()), { recursive: true });
  writeFileSync(configPath(), '[assistant]\non = true\n');
  store.startRunning(now);
  return home;
}

/** Where a hosted model is asked in these tests: requests to it go to the fake server (toFake). */
const OPENROUTER = 'https://openrouter.ai/api/v1';
export const HERE = 'near/ornith';
export const HOSTED = 'openrouter/lab/magpie';

/** A config whose chat model runs on the fake server on this Mac, and whose OpenRouter is the fake hosted one. */
export function backgroundConfigFor(near: FakeOpenAI, over: Partial<Config> = {}): Config {
  const c: Config = {
    ...structuredClone(DEFAULTS),
    ...{ startOllama: false, host: 'http://127.0.0.1:1', local: NO_LOCAL_SERVER },
  };
  c.assistant = { ...c.assistant, on: true };
  c.models = { ...c.models, chat: HERE, fast: HERE, heavy: '', assistant: '' };
  c.providers = { ...c.providers, near: { kind: 'llama-server', baseUrl: `${near.base}/v1` } };
  Object.assign(c, over);
  setProviders(c.providers);
  return c;
}

/** Sends what is meant for OpenRouter to `hosted`, on this machine. Undo with vi.unstubAllGlobals. */
export function toFake(hosted: FakeOpenAI): void {
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(OPENROUTER) ? `${hosted.base}/v1${url.slice(OPENROUTER.length)}` : input, init);
  });
}

export const aRun = (over: Partial<BackgroundRun> = {}): BackgroundRun => ({
  ...{ id: 'run-1', purpose: 'draft', ref: '', cause: 'job:1', pieces: [], ownWords: '' },
  ...over,
});

export const aHost = (run: BackgroundRun): BackgroundHost => ({
  run,
  since: 0,
  finish: () => {},
  draft: async () => ({ problem: 'not here' }),
});
