import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import type { Config } from '../src/config';
import { FakeOpenAI } from './fake-openai';

/*
 * quail's llama-server router holds one model at a time. A job of a session that asked for another one, such as the
 * search decision before an answer, unloaded the conversation's model and loaded it again (a median of 14 s).
 */

vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: vi.fn(async () => []),
}));

const { DEFAULTS } = await import('../src/config');
const { LET_GO_MS } = await import('../src/interaction/heldkey');
const { DEFAULT_PROVIDERS, localProvider, setProviders } = await import('../src/llm/providers');
const { createSession } = await import('../src/modes');
const { closeDb } = await import('../src/store/db');
const { addRecord } = await import('../src/store/memory');
const { App } = await import('../src/ui/app');

const llama = new FakeOpenAI('llama');

beforeAll(() => llama.start());
afterAll(() => llama.close());
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-jobs-'));
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  closeDb();
  llama.routerModels = [
    { id: 'chat-model', status: 'loaded' },
    { id: 'other-model', status: 'unloaded' },
    { id: 'fast-model', status: 'unloaded' },
  ];
  // Every job asks for JSON; every other request is an answer.
  llama.responder = (body) => (body.response_format ? { content: '{"search":false,"query":""}' } : undefined);
});
afterEach(() => {
  closeDb();
  setProviders(DEFAULT_PROVIDERS);
  llama.reset();
  vi.unstubAllEnvs();
});

function config(capture: Config['memory']['capture'] = 'off'): Config {
  const port = Number(new URL(llama.base).port);
  const c: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'always',
    checkpoints: false,
    memory: { capture, remote: '' },
    local: { ...DEFAULTS.local, port, start: false, slotCache: false },
    models: { ...DEFAULTS.models, chat: 'local/chat-model', fast: 'local/fast-model', embed: '' },
  };
  c.providers = { ...c.providers, local: localProvider(port) };
  setProviders(c.providers);
  return c;
}

const session = (c = config()) =>
  createSession({ config: c, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-proj-')) }) as Session;

/** A turn on what the owner typed: a search is planned only from typed words. */
async function run(s: Session, input: string, more: Partial<Parameters<Session['run']>[1]> = {}) {
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, ownWords: input };
  for await (const e of s.run(input, { ...opts, ...more })) events.push(e);
  return events;
}

/** The model of each request, and whether it was a job (which asks for JSON). */
const asked = () => llama.requests.map((r) => [r.model, r.response_format ? 'job' : 'answer']);

describe("a session's jobs on quail's router", () => {
  it("plans the search before an answer with the conversation's model", async () => {
    const s = session();
    llama.script = [{ content: 'one' }, { content: 'two' }];
    await run(s, 'who won the cup?');
    await run(s, 'and the year before?');
    expect(asked()).toEqual([
      ['chat-model', 'job'],
      ['chat-model', 'answer'],
      ['chat-model', 'job'],
      ['chat-model', 'answer'],
    ]);
  });

  it('follows /model', async () => {
    const s = session();
    s.model = 'local/other-model';
    llama.script = [{ content: 'one' }];
    await run(s, 'who won the cup?');
    expect(asked()).toEqual([
      ['other-model', 'job'],
      ['other-model', 'answer'],
    ]);
  });

  it("sorts a fact the memory tool saves with the conversation's model", async () => {
    const s = session();
    llama.script = [
      { tool_calls: [{ function: { name: 'memory', arguments: { action: 'save', text: 'Likes jazz.' } } }] },
      { content: 'Saved.' },
    ];
    await run(s, 'remember that I like jazz');
    // The search decision, the call, sorting the fact, the answer.
    expect(asked()).toEqual([
      ['chat-model', 'job'],
      ['chat-model', 'answer'],
      ['chat-model', 'job'],
      ['chat-model', 'answer'],
    ]);
  });
});

describe('a message sent into a turn that the heavy model has', () => {
  it('has its search planned by that model, which answers it', async () => {
    const calculate = (expression: string) => ({
      tool_calls: [{ function: { name: 'calculate', arguments: { expression } } }],
    });
    const c = { ...config(), escalation: 'handover' as const, escalateAfter: 1 };
    const s = session({ ...c, models: { ...c.models, heavy: 'local/other-model' } });
    llama.script = [calculate('two plus'), calculate('2 + 2'), { content: 'Four, and yes.' }];
    // The message waits from the first step the heavy model makes.
    const waits = () => llama.requests.at(-1)?.model === 'other-model';
    await run(s, 'what is two plus two?', { steering: { waits, take: waits } });
    await run(s, 'and is that even?', { steers: true });
    expect(asked()).toEqual([
      ['chat-model', 'job'],
      ['chat-model', 'answer'],
      ['other-model', 'answer'],
      ['other-model', 'job'],
      ['other-model', 'answer'],
    ]);
  });
});

describe("the terminal's memory jobs on quail's router", () => {
  /** The app on `s`, with what it wrote and a way to type a line. */
  function terminal(s: Session) {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
    Object.assign(stdout, { columns: 120, rows: 40 });
    let written = '';
    stdout.on('data', (chunk) => (written += chunk));
    const app = render(createElement(App, { session: s, version: 'test', showBanner: false }), {
      stdin,
      stdout,
      debug: true,
      patchConsole: false,
      exitOnCtrlC: false,
    });
    const shows = (text: string) => vi.waitFor(() => expect(written).toContain(text), { timeout: 10_000 });
    const press = async (keys: string) => {
      stdin.push(keys);
      await new Promise((r) => setTimeout(r, 60));
    };
    const type = async (line: string) => {
      await press(line);
      await press('\r');
    };
    return { app, shows, press, type };
  }

  /** Requests that asked for this kind of job, by a phrase of its instructions. */
  const jobs = (about: RegExp) => llama.requests.filter((r) => about.test(JSON.stringify(r.messages)));

  it("reviews what to remember at exit, and rebuilds the profile, with the conversation's model", async () => {
    addRecord({ text: 'Is a nurse in Leeds.', source: 'user' });
    llama.responder = (body) => {
      const asks = JSON.stringify(body.messages);
      if (/profile of the user/.test(asks)) return { content: '{"identity":"A nurse in Leeds."}' };
      if (/what a personal assistant should remember/.test(asks)) return { content: '{"facts":["Keeps bees."]}' };
      if (body.response_format) return { content: '{}' };
      return { content: /And a cat/.test(asks) ? 'A cat too.' : 'Lovely, bees.' };
    };
    const { app, shows, press, type } = terminal(session({ ...config('ask'), grounding: 'off' }));
    await shows('Message quail');
    await type('I keep bees.');
    await shows('Lovely, bees.');
    await type('And a cat.'); // one message is too little to look back on
    await shows('A cat too.');
    await type('/memory profile rebuild');
    await shows('A nurse in Leeds.');
    await type('/exit');
    await shows('Remember these for next time?');
    await new Promise((r) => setTimeout(r, LET_GO_MS + 100)); // or it would be the Enter that ran /exit, still held down
    await press('\r');
    await app.waitUntilExit();
    expect(jobs(/profile of the user/)).toHaveLength(1);
    expect(jobs(/what a personal assistant should remember/)).toHaveLength(1);
    expect(jobs(/sort facts/)).toHaveLength(1);
    expect(new Set(llama.requests.map((r) => r.model))).toEqual(new Set(['chat-model']));
  }, 30_000);
});
