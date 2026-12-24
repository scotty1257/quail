import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { setLinks } from '../src/links';
import { createSession } from '../src/modes';
import { App } from '../src/ui/app';
import { FakeOllama } from './fake-ollama';

/*
 * A live turn in the terminal: the model searches, then answers citing [1]. With links on, the printed answer links the
 * number to the first result, through the transcript's own path (the turn's sources onto the answer it pushes).
 */
const fake = new FakeOllama();
const realFetch = globalThis.fetch;

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-cite-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.host !== 'search.test') return realFetch(input, init);
    const results = [{ title: 'Quail facts', url: 'https://birds.example/quail', content: 'Small birds.' }];
    return new Response(JSON.stringify({ results }), { status: 200 });
  });
  setLinks('on');
});
afterAll(async () => {
  setLinks('off');
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await fake.close();
});

function fakeStdout() {
  const s = new PassThrough() as unknown as NodeJS.WriteStream & { frames: string[] };
  s.frames = [];
  s.columns = 100;
  s.rows = 30;
  const write = s.write.bind(s);
  s.write = ((chunk: string) => {
    s.frames.push(String(chunk));
    return write(chunk);
  }) as typeof s.write;
  return s;
}

describe('a cited answer in the terminal', () => {
  it('links the number to the search result it cites', async () => {
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'auto',
      checkpoints: false,
      web: { ...DEFAULTS.web, provider: 'searxng', searxngUrl: 'http://search.test' },
      memory: { ...DEFAULTS.memory, capture: 'off' },
      models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    };
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cite-'));
    const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
    fake.script = [
      { tool_calls: [{ function: { name: 'web_search', arguments: { query: 'quail' } } }] },
      { content: 'Quail are small birds [1].' },
    ];
    const stdout = fakeStdout();
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    const app = render(
      createElement(App, {
        session,
        version: 'test',
        oneShot: true,
        showBanner: false,
        initialPrompt: { text: 'what is a quail?' },
      }),
      { stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    const answered = () => stdout.frames.some((f) => f.includes('small birds'));
    await vi.waitFor(() => expect(answered()).toBe(true), { timeout: 5000 });
    app.unmount();
    const printed = stdout.frames.findLast((f) => f.includes('small birds')) ?? '';
    const colour = '(?:\\x1b\\[[0-9;]*m)*';
    const linked = new RegExp(`\\x1b\\]8;;https://birds\\.example/quail\\x07${colour}1${colour}\\x1b\\]8;;\\x07`);
    expect(printed).toMatch(linked);
  });
});
