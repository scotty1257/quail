import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, ApprovalAnswer, ApprovalRequest, Session } from '../src/agent/session';
import { runHeadless } from '../src/cli/headless';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { exitSteps, forkSession, resumeSession, savedConversation, switchMode } from '../src/interaction/lifecycle';
import { reviseConversation } from '../src/interaction/revise';
import { cmdCompact } from '../src/interaction/slash/history';
import type { CommandContext, CommandHost } from '../src/interaction/slash/host';
import { pinForTurn } from '../src/interaction/turnpins';
import { type ChatOptions, chatStream, embed } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { resetEmbedState } from '../src/memory';
import { type CaptureSource, captureFromSession, liveSource } from '../src/memory/capture';
import { runMemoryCommand } from '../src/memory/commands';
import { searchEpisodes, summariseEpisode } from '../src/memory/episodes';
import { createSession } from '../src/modes';
import { closeMoneyDb, getMoneyDb } from '../src/money/db';
import * as store from '../src/store/db';
import type { FakeRequest, Reply } from './fake-ollama';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { NO_LOCAL_SERVER, realTempDir } from './helpers';
import { addAccount, addMove, stubDataFolder } from './money-fixture';

/**
 * A conversation that read the owner's money records never leaves this Mac. A fake stands in for every hosted model;
 * `sentOut` has each address asked there, chat or not, and has to stay empty. All records here are made up.
 */

const STAYS =
  'This conversation has your money records in it, so it stays on this Mac. Pick a local model, or start a new conversation.';
const HOSTED = 'https://hosted.example';
const OWN_MAIL = {
  ...DEFAULTS.mail,
  address: 'me@example.com',
  imap: 'imap.example.com:993',
  smtp: 'smtp.example.com:465',
};
const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');
let sentOut: string[] = [];
let platform: PropertyDescriptor | undefined;

beforeAll(async () => {
  await ollama.start();
  await hosted.start();
});
afterAll(() => {
  ollama.close();
  hosted.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  ollama.reset();
  hosted.reset();
  resetEmbedState();
  stubDataFolder('money-stays');
  store.closeDb();
  closeMoneyDb();
  const provider = { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' };
  // generate_image asks OpenRouter by itself, so that one leads to the fake too.
  setProviders({
    ...DEFAULT_PROVIDERS,
    hosted: provider,
    openrouter: { ...DEFAULT_PROVIDERS.openrouter, ...provider },
  });
  sentOut = [];
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith(HOSTED)) return real(input, init);
    sentOut.push(url);
    return real(hosted.base + url.slice(HOSTED.length), init);
  });
  platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  const account = addAccount();
  addMove(account, '2026-11-03', -4250, 'Lidl', { category: 'Groceries' });
});
afterEach(() => {
  if (platform) Object.defineProperty(process, 'platform', platform);
  vi.unstubAllGlobals();
  closeMoneyDb();
  store.closeDb();
  vi.unstubAllEnvs();
});

/** Every other model is hosted, and nothing asks before it uses the network: only the rule on money is left. */
function config(over: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    local: NO_LOCAL_SERVER,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 0,
    permissions: { ...DEFAULTS.permissions, askNetworkAfterSecrets: false },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    models: {
      ...DEFAULTS.models,
      ask: 'small',
      chat: 'small',
      code: 'small',
      work: 'small',
      heavy: 'hosted/heavy',
      fast: 'hosted/fast',
      agent: 'hosted/agent',
      embed: 'hosted/embed',
    },
    ...over,
  };
}

const chat = (c = config(), model = 'small'): Session =>
  createSession({ config: c, mode: 'chat', cwd: realTempDir('money-stays'), model, skills: false, drawsCards: true });

const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const MONEY = call('money', { report: 'spending', from: '2026-11-01', to: '2026-11-30' });

interface Turn {
  events: AgentEvent[];
  asked: ApprovalRequest[];
  /** What the tools answered. */
  results: string[];
  notices: string[];
}

/** One turn in which the local model says `replies`. */
async function turn(s: Session, replies: Reply[], answer: ApprovalAnswer = 'yes', text = 'go on'): Promise<Turn> {
  ollama.script = [...replies];
  const events: AgentEvent[] = [];
  const asked: ApprovalRequest[] = [];
  const approve = async (request: ApprovalRequest) => {
    asked.push(request);
    return answer;
  };
  const signal = new AbortController().signal;
  for await (const event of s.run(text, { signal, approve, interactive: true, atThisMac: true, ownWords: text }))
    events.push(event);
  return {
    events,
    asked,
    results: events.flatMap((e) => (e.type === 'tool_end' ? [e.result.output] : [])),
    notices: events.flatMap((e) => (e.type === 'notice' ? [e.text] : [])),
  };
}

/** A conversation that has just been told what was spent in November. */
async function withMoney(c = config()): Promise<Session> {
  const s = chat(c);
  const { results } = await turn(s, [MONEY, { content: 'You spent 42.50 EUR.' }]);
  expect(results[0]).toContain('42.50');
  expect(s.holdsMoney).toBe(true);
  countFromHere();
  return s;
}

/**
 * Forgets what was asked until now. Before there was money in the conversation, the heavy model's provider was asked
 * for that model's window, and nothing else.
 */
function countFromHere(): void {
  expect(sentOut.filter((url) => url !== `${HOSTED}/v1/models`)).toEqual([]);
  sentOut = [];
  ollama.requests = [];
}

/** What the owner reads when they send another message on a hosted model, which has to reach nobody. */
async function refusedOn(s: Session, model = 'hosted/m'): Promise<void> {
  s.model = model;
  const { notices } = await turn(s, []);
  expect(notices).toEqual([STAYS]);
  expect(sentOut).toEqual([]);
  expect(ollama.requests).toEqual([]);
}

const reopened = (s: Session): Session => {
  const saved = store.loadSessionById(s.id);
  if (!saved) throw new Error('It was not saved.');
  return resumeSession(chat(), saved);
};

describe('a hosted model picked after the money was read', () => {
  it('gets nothing, and the owner reads why', async () => {
    await refusedOn(await withMoney());
  });

  it('gets nothing where askNetworkAfterSecrets is on either', async () => {
    await refusedOn(await withMoney(config({ permissions: DEFAULTS.permissions })));
  });

  it("gets nothing when it is one of Ollama's cloud, or one Ollama doesn't know", async () => {
    ollama.cloud = ['qwen-cloud'];
    const s = await withMoney();
    for (const model of ['qwen-cloud', 'never-heard-of-it', 'gpt-oss:120b-cloud']) await refusedOn(s, model);
  });

  it('is not even asked for the window of its heavy model', async () => {
    const s = await withMoney();
    s.config.models.heavy = 'hosted/another';
    await turn(s, [{ content: 'Fine.' }]);
    expect(sentOut).toEqual([]);
  });

  it('leaves the conversation to go on with a local model', async () => {
    const s = await withMoney();
    await refusedOn(s);
    s.model = 'small';
    const { notices } = await turn(s, [{ content: 'Here I am.' }]);
    expect(notices).toEqual([]);
    expect(ollama.requests).toHaveLength(1);
  });

  it('gets nothing after a compaction', async () => {
    const s = await withMoney();
    ollama.responder = () => ({
      content: '{"facts":["Groceries came to 42.50 EUR"],"summary":"They asked about food."}',
    });
    for (let i = 0; i < 4; i++) await turn(s, [{ content: 'ok '.repeat(400) }]);
    await s.compact(new AbortController().signal);
    ollama.responder = undefined;
    ollama.requests = [];
    expect(s.holdsMoney).toBe(true);
    await refusedOn(s);
  });

  it('gets no summary to make', async () => {
    const s = await withMoney();
    s.model = 'hosted/m';
    const said: string[] = [];
    const host = {
      session: () => s,
      busy: () => false,
      notice: (text: string) => said.push(text),
      working: (_: string, run: (signal: AbortSignal) => Promise<unknown>) => run(new AbortController().signal),
    } as unknown as CommandHost;
    await cmdCompact({ host, args: '' } as unknown as CommandContext);
    expect(said).toEqual([STAYS]);
    // Whoever asks for one some other way finds the same rule where requests leave.
    await s.compact(new AbortController().signal).catch(() => undefined);
    expect(sentOut).toEqual([]);
  });

  it('gets nothing by a retry, which leaves the conversation whole', async () => {
    const s = await withMoney();
    s.model = 'hosted/m';
    const before = s.conversation.view.messages.length;
    const host = { session: () => s, busy: () => false, closing: () => false, notice: () => {} };
    const outcome = await reviseConversation(host as unknown as CommandHost, { action: 'retry' });
    expect(outcome).toMatchObject({ ok: false, message: STAYS });
    expect(s.conversation.view.messages).toHaveLength(before);
    expect(sentOut).toEqual([]);
  });

  it('gets nothing once every message was cut away', async () => {
    const s = await withMoney();
    s.cutTo(0);
    expect(s.holdsMoney).toBe(true);
    await refusedOn(s);
  });

  it('gets nothing of a mockup or a 3D part after /clear', async () => {
    const s = await withMoney();
    const show = call('mockup', { action: 'show', name: 'Spent 42.50', html: '<p>42.50 EUR</p>' });
    expect((await turn(s, [show, { content: 'Shown.' }])).results[0]).not.toContain('Invalid');
    s.clear();
    s.model = 'hosted/m';
    hosted.script = [call('mockup', { action: 'list' }), { content: 'Hello.' }];
    await turn(s, []);
    expect(hosted.requests.length).toBeGreaterThan(1);
    expect(JSON.stringify(hosted.requests)).not.toContain('42.50');
  });

  it('may have the next conversation after /clear', async () => {
    const s = await withMoney();
    s.clear();
    expect(s.holdsMoney).toBe(false);
    s.model = 'hosted/m';
    hosted.script = [{ content: 'Hello.' }];
    await turn(s, []);
    expect(hosted.requests).toHaveLength(1);
  });
});

describe('the conversation kept, copied or carried on elsewhere', () => {
  it('is still held here when it is opened again', async () => {
    const again = reopened(await withMoney());
    expect(again.holdsMoney).toBe(true);
    await refusedOn(again);
  });

  it('is still held here when it was compacted before it was opened again', async () => {
    const s = await withMoney();
    s.cutTo(0, { resending: true });
    const again = reopened(s);
    expect(again.conversation.view.messages).toEqual([]);
    expect(again.holdsMoney).toBe(true);
  });

  it('is saved as such before the first figure is read', async () => {
    const s = chat();
    getMoneyDb().exec('DROP TABLE transactions');
    await turn(s, [MONEY]);
    expect(store.loadSessionById(s.id)?.holdsMoney).toBe(true);
  });

  it('is still held here as a copy, also of the part before the money', async () => {
    const s = chat();
    await turn(s, [{ content: 'Hi.' }]);
    const before = s.conversation.view.messages.length;
    await turn(s, [MONEY]);
    countFromHere();
    for (const count of [before, s.conversation.view.messages.length]) {
      const copy = forkSession(s, count);
      expect(copy.holdsMoney).toBe(true);
      expect(reopened(copy).holdsMoney).toBe(true);
      await refusedOn(copy);
    }
  });

  it('is still held here in another mode', async () => {
    const s = await withMoney();
    const code = switchMode(s, 'code');
    expect(code.holdsMoney).toBe(true);
    await refusedOn(code);
  });

  it('is held here in a second window, once that takes in what the first one read', async () => {
    const first = chat();
    await turn(first, [{ content: 'Hi.' }]);
    const second = reopened(first);
    await turn(first, [MONEY]);
    expect(second.holdsMoney).toBe(false);
    second.catchUp();
    expect(second.holdsMoney).toBe(true);
    countFromHere();
    await refusedOn(second);
  });

  it('reads a row saved without the note as one that holds none', async () => {
    const s = chat();
    await turn(s, [{ content: 'Hi.' }]);
    const saved = store.loadSessionById(s.id);
    expect(saved?.holdsMoney).toBe(false);
    expect(savedConversation(saved)).toMatchObject({ holdsMoney: false });
  });
});

describe('what goes on beside the main model', () => {
  const missing = ['1', '2', '3'].map((n) => call('read_file', { path: `missing${n}.txt` }));

  it.each(['handover', 'consult'] as const)(
    'keeps three failures from the hosted heavy model (%s)',
    async (escalation) => {
      const s = await withMoney(config({ escalateAfter: 3, escalation }));
      const { events, notices } = await turn(s, [...missing, { content: 'done' }]);
      expect(events.some((e) => e.type === 'escalated')).toBe(false);
      expect(notices.join('\n')).toContain('money records');
      // The setting it would name for a secret doesn't lift this.
      expect(notices.join('\n')).not.toContain('askNetworkAfterSecrets');
      expect(sentOut).toEqual([]);
    },
  );

  it('refuses ask_expert before the owner is asked', async () => {
    const s = await withMoney();
    const { asked, results } = await turn(s, [call('ask_expert', { question: 'Is 42.50 EUR a lot for food?' })]);
    expect(results.join('\n')).toContain('money records');
    expect(asked).toEqual([]);
    expect(sentOut).toEqual([]);
  });

  it('refuses generate_image, whose model is a hosted one too', async () => {
    const s = await withMoney(config({ images: { ...DEFAULTS.images, local: false } }));
    const { asked, results } = await turn(s, [call('generate_image', { prompt: 'A bill of 42.50 EUR' })]);
    expect(results.join('\n')).toContain('money records');
    expect(asked).toEqual([]);
    expect(sentOut).toEqual([]);
  });

  it('asks before a picture is drawn on this Mac, whose words are kept beside it', async () => {
    const s = await withMoney(config({ images: { ...DEFAULTS.images, local: true } }));
    s.auto = true;
    const { asked, results } = await turn(s, [call('generate_image', { prompt: 'A bill of 42.50 EUR' })], 'no');
    expect(asked.map((a) => a.reason)).toEqual([expect.stringContaining('A bill of 42.50 EUR')]);
    expect(results.join('\n')).not.toContain('hosted model');
    expect(sentOut).toEqual([]);
  });

  it("keeps the turn of a command that names a hosted model on the conversation's own", async () => {
    const s = await withMoney();
    const { unpin, kept } = pinForTurn(s, { model: 'hosted/m' });
    expect(kept).toContain('money records');
    expect(kept).not.toContain('askNetworkAfterSecrets');
    await turn(s, [{ content: 'ok' }]);
    unpin();
    expect(ollama.requests.map((r) => r.model)).toEqual(['small']);
    expect(sentOut).toEqual([]);
  });

  it('keeps a subagent on a hosted model of its own here', async () => {
    const s = switchMode(await withMoney(), 'code');
    ollama.responder = (r: FakeRequest) =>
      r.messages.some((m) => m.content.includes('[subagent:')) ? { content: 'Nothing found.' } : undefined;
    await turn(s, [call('task', { agent: 'explore', task: 'Look for 42.50' }), { content: 'done' }]);
    ollama.responder = undefined;
    expect(ollama.requests.length).toBeGreaterThan(1);
    expect(sentOut).toEqual([]);
  });

  it('plans no automatic search with a hosted fast model', async () => {
    const s = await withMoney(config({ web: { ...DEFAULTS.web, searxngUrl: `${HOSTED}/search` } }));
    s.grounding = 'always';
    await turn(s, [{ content: 'ok' }]);
    expect(sentOut).toEqual([]);
  });

  it('recalls memories without a hosted embedding model', async () => {
    const s = await withMoney();
    for (let i = 0; i < 30; i++) store.addMemory(`Fact number ${i}`);
    await turn(s, [call('memory', { action: 'search', text: 'fact number' })]);
    expect(sentOut).toEqual([]);
  });
});

describe('/memory search', () => {
  it('looks up what was typed in a chat with money records without a hosted embedding model', async () => {
    store.addMemory('Fact number 1');
    const { markdown } = await runMemoryCommand(config(), ['search', 'fact'], 'conversation', {
      inUse: 'small',
      holdsMoney: true,
    });
    expect(markdown).toContain('Fact number 1');
    expect(sentOut).toEqual([]);
    await runMemoryCommand(config(), ['search', 'fact'], 'conversation', { inUse: 'small', holdsMoney: false });
    expect(sentOut).toHaveLength(1);
  });
});

describe('where requests leave', () => {
  const request = { messages: [{ role: 'user', content: 'x' }], carries: undefined, holdsMoney: true };
  const send = async (model: string, o: Omit<ChatOptions, 'model'> = request) => {
    for await (const _ of chatStream(ollama.host, { ...o, model }));
  };

  it("refuses a request with money for a model that isn't known to run here", async () => {
    for (const model of ['hosted/m', 'openrouter/acme/big', 'never-heard-of-it', 'x:cloud'])
      await expect(send(model)).rejects.toThrow(STAYS);
    expect(await embed(ollama.host, 'hosted/embed', ['x'], undefined, true)).toBeUndefined();
    expect(sentOut).toEqual([]);
    expect(ollama.requests).toEqual([]);
  });

  describe('to an address on this Mac', () => {
    /** Ollama's own OpenAI-style address, given a name, and whether the model there is passed on to its cloud. */
    const throughOllama = (name: string, isPassedOn: boolean) => {
      setProviders({ ...DEFAULT_PROVIDERS, mine: { baseUrl: `${ollama.host}/v1`, apiKey: 'test-key' } });
      const model = { name, size: 1, modified_at: '', ...(isPassedOn && { remote_host: 'x' }) };
      const real = globalThis.fetch;
      const posted: string[] = [];
      vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url === `${ollama.host}/api/tags`) return Promise.resolve(Response.json({ models: [model] }));
        if (init?.method === 'POST') posted.push(url);
        return real(input, init);
      });
      return posted;
    };

    it('refuses one that the server there passes on to a cloud', async () => {
      const posted = throughOllama('passed-on', true);
      await expect(send('mine/passed-on')).rejects.toThrow(STAYS);
      expect(await embed(ollama.host, 'mine/passed-on', ['x'], undefined, true)).toBeUndefined();
      expect(posted).toEqual([]);
    });

    it('makes one whose model runs there, though nobody had asked where it does', async () => {
      const posted = throughOllama('stays-there', false);
      await send('mine/stays-there').catch(() => {}); // the fake has no such address
      expect(posted).toHaveLength(1);
    });
  });

  it('lets any other through', async () => {
    hosted.script = [{ content: 'ok' }];
    await send('hosted/m', { ...request, holdsMoney: false });
    expect(hosted.requests).toHaveLength(1);
  });
});

describe('memory', () => {
  const three = async (s: Session) => {
    for (const text of ['I am a nurse in Leeds.', 'I like to cook.', 'My sister is called Ada.'])
      await turn(s, [{ content: 'Noted.' }], 'yes', text);
  };
  const auto = (fast: string) => {
    const c = config();
    return { ...c, memory: { ...c.memory, capture: 'auto' as const }, models: { ...c.models, fast, embed: '' } };
  };
  const answers = (r: FakeRequest): Reply | undefined => {
    if (!r.format) return undefined;
    const asked = JSON.stringify(r.format);
    if (asked.includes('facts')) return { content: '{"facts":["Is a nurse in Leeds."]}' };
    return { content: '{"title":"Money talk","summary":"They asked about food.","topics":["food"]}' };
  };

  it.each(['small', 'hosted/fast'])(
    'captures nothing and stores no episode, with %s as the fast model',
    async (fast) => {
      const c = auto(fast);
      const s = await withMoney(c);
      await three(s);
      ollama.requests = [];
      ollama.responder = answers;
      expect(await captureFromSession(c, liveSource(s))).toEqual([]);
      expect(await summariseEpisode(c, liveSource(s))).toBeUndefined();
      expect(ollama.requests).toEqual([]);
      expect(store.allMemories(10)).toEqual([]);
      expect(searchEpisodes('money')).toEqual([]);
      expect(sentOut).toEqual([]);
    },
  );

  it('captures from one that read no money, so the test above means something', async () => {
    const c = auto('small');
    const s = chat(c);
    await three(s);
    ollama.responder = answers;
    expect(await captureFromSession(c, liveSource(s))).toHaveLength(1);
    expect(searchEpisodes('money')).toHaveLength(1);
  });

  it('keeps nothing when the money is read while the capture is under way', async () => {
    const c = auto('small');
    const s = chat(c);
    await three(s);
    const live = liveSource(s);
    let holdsMoney = false;
    const source: CaptureSource = {
      id: live.id,
      mode: live.mode,
      cwd: live.cwd,
      messages: live.messages,
      get holdsMoney() {
        return holdsMoney;
      },
    };
    ollama.responder = (r) => {
      holdsMoney = true;
      return answers(r);
    };
    expect(await captureFromSession(c, source)).toEqual([]);
    expect(searchEpisodes('money')).toEqual([]);
  });

  it('offers no facts at exit', () => {
    const o = { busy: false, mode: 'chat' as Mode, userTurns: 3, capture: 'ask' as const };
    expect(exitSteps({ ...o, holdsMoney: false }).offerMemories).toBe(true);
    expect(exitSteps({ ...o, holdsMoney: true }).offerMemories).toBe(false);
  });

  it('saves what the owner asks for once they have seen it, in auto mode too', async () => {
    const s = await withMoney();
    s.auto = true;
    const save = call('memory', { action: 'save', text: 'Wants to spend under 300 EUR on food.' });
    const { asked } = await turn(s, [save]);
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toContain('Wants to spend under 300 EUR on food.');
    expect(store.allMemories(10).map((m) => m.text)).toEqual(['Wants to spend under 300 EUR on food.']);
    expect(sentOut).toEqual([]);
  });

  it('saves nothing after a no, and asks nothing in any other conversation', async () => {
    const save = call('memory', { action: 'save', text: 'Likes tea.' });
    await turn(await withMoney(), [save], 'no');
    expect(store.allMemories(10)).toEqual([]);
    const c = config();
    const { asked } = await turn(chat({ ...c, models: { ...c.models, fast: 'small', embed: '' } }), [save]);
    expect(asked).toEqual([]);
    expect(store.allMemories(10)).toHaveLength(1);
  });
});

describe('what a tool keeps outside the conversation', () => {
  const SALARY = 'Ask for more than 2500 EUR a month';
  const soon = '2099-05-04 10:00';
  const KEPT: [tool: string, args: Record<string, unknown>][] = [
    ['todos', { action: 'add', text: SALARY }],
    ['notes', { action: 'add', title: 'Pay', text: SALARY }],
    ['reminders', { action: 'add', title: SALARY }],
    ['reminders', { action: 'add_event', title: SALARY, when: soon }],
    ['memory', { action: 'save', text: SALARY }],
  ];

  it.each(KEPT)('%s asks first in auto mode, with all of the text: %j', async (tool, args) => {
    const s = await withMoney();
    s.auto = true;
    const { asked } = await turn(s, [call(tool, args)], 'no');
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toContain(SALARY);
    expect(asked[0].reason).toMatch(/other chats .*hosted models/);
  });

  it('says so too of a call that the model wrote as text', async () => {
    const s = await withMoney();
    s.auto = true;
    const args = { action: 'add', title: SALARY };
    const { asked } = await turn(
      s,
      [{ content: `<tool_call>${JSON.stringify({ name: 'reminders', arguments: args })}</tool_call>` }],
      'no',
    );
    expect(asked).toHaveLength(1);
    expect(asked[0].reason).toContain(SALARY);
  });

  it('gives a hosted chat nothing of a todo that was refused', async () => {
    const add = call('todos', { action: 'add', text: SALARY });
    await turn(await withMoney(), [add], 'no');
    hosted.script = [{ content: 'Hello.' }];
    await turn(chat(config(), 'hosted/m'), []);
    expect(hosted.requests.length).toBeGreaterThan(0);
    expect(JSON.stringify(hosted.requests)).not.toContain('2500');
    // It would have been there, so the line above means something.
    sentOut = [];
    await turn(await withMoney(), [add], 'yes');
    hosted.script = [{ content: 'Hello.' }];
    await turn(chat(config(), 'hosted/m'), []);
    expect(JSON.stringify(hosted.requests)).toContain('2500');
  });

  it('tells another conversation in the folder nothing of a background command', async () => {
    const [cwd, s] = [realTempDir('money-jobs'), await withMoney()];
    s.cwd = cwd;
    const start = call('run_command', { command: 'echo 2500 EUR', background: true });
    expect((await turn(s, [start, { content: 'ok' }])).results[0]).toContain('2500');
    const other = createSession({ config: config(), mode: 'code', cwd, model: 'hosted/m', skills: false });
    hosted.script = [call('jobs', { action: 'list' }), call('jobs', { action: 'output', id: 1 }), { content: 'ok' }];
    await turn(other, []);
    expect(hosted.requests).toHaveLength(3);
    expect(JSON.stringify(hosted.requests)).not.toContain('2500');
    // The conversation that started it goes on with it.
    const { results } = await turn(switchMode(s, 'code'), [call('jobs', { action: 'list' }), { content: 'ok' }]);
    expect(results[0] ?? '').toContain('2500');
  });

  describe('with the assistant on', () => {
    const on = () => config({ assistant: { ...DEFAULTS.assistant, on: true }, mail: OWN_MAIL });
    const ACTS: [tool: string, args: Record<string, unknown>, whole: string[]][] = [
      [
        'reminders',
        { action: 'add', title: SALARY, notes: 'Rent is 900', list: 'Bills 40' },
        [SALARY, 'Rent is 900', 'Bills 40'],
      ],
      [
        'reminders',
        { action: 'add_event', title: SALARY, when: soon, place: 'Bank 7', notes: 'Rent is 900' },
        [SALARY, 'Bank 7', 'Rent is 900'],
      ],
      [
        'assistant',
        { action: 'mail', to: 'ada@example.com', subject: 'Pay 3', text: SALARY },
        [SALARY, 'Pay 3', 'ada@example.com'],
      ],
    ];

    it.each(ACTS)('%s asks first in auto mode, with all of the text: %j', async (tool, args, whole) => {
      const s = await withMoney(on());
      s.auto = true;
      const { asked, results } = await turn(s, [call(tool, args)], 'no');
      expect(asked, results[0]).toHaveLength(1);
      for (const part of whole) expect(asked[0].reason).toContain(part);
      expect(asked[0].reason).toMatch(/other chats .*hosted models/);
    });

    it('a hosted chat finds nothing of an act that was refused', async () => {
      await turn(await withMoney(on()), [call('reminders', { action: 'add', title: SALARY })], 'no');
      expect(JSON.stringify(store.getDb().prepare('SELECT * FROM effects').all())).not.toContain('2500');
      expect(JSON.stringify(store.getDb().prepare('SELECT * FROM inbox').all())).not.toContain('2500');
      // Any other conversation keeps the record.
      await turn(chat(on()), [call('reminders', { action: 'add', title: 'Buy milk' })], 'no');
      expect(JSON.stringify(store.getDb().prepare('SELECT * FROM effects').all())).toContain('Buy milk');
    });
  });

  it('asks when the money is read in the same reply', async () => {
    const add = { function: { name: 'todos', arguments: { action: 'add', text: SALARY } } };
    const { asked } = await turn(chat(), [{ tool_calls: [...(MONEY.tool_calls ?? []), add] }], 'no');
    expect(asked.map((a) => a.reason)).toEqual([expect.stringContaining(SALARY)]);
    expect(store.listTodos()).toEqual([]);
  });

  it('refuses it in a headless run, also with --auto, where nobody can answer', async () => {
    const s = await withMoney();
    s.auto = true;
    ollama.script = [call('todos', { action: 'add', text: SALARY }), { content: 'ok' }];
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const said = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    await runHeadless(s, { text: 'go on' }, 'text');
    expect(said.mock.calls.join('')).toContain('other chats');
    expect(store.listTodos()).toEqual([]);
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('asks nothing in any other conversation', async () => {
    const { asked } = await turn(chat(), [call('todos', { action: 'add', text: 'Buy milk' })]);
    expect(asked).toEqual([]);
    expect(store.listTodos()).toHaveLength(1);
  });

  it('keeps a long output in a folder that another conversation is asked about', async () => {
    const page = join(realTempDir('money-long'), 'long.txt');
    writeFileSync(page, 'figure 2500\n'.repeat(9000));
    const s = await withMoney();
    const { results } = await turn(s, [call('run_command', { command: `cat ${page}` }), { content: 'ok' }]);
    const file = /(\/\S+\.txt)[^\n]*\]?/.exec(results[0].split('ull output').at(-1) ?? '')?.[1];
    expect(file).toBeDefined();
    const { asked } = await turn(chat(), [call('read_file', { path: file })], 'no');
    expect(asked[0]?.reason).toContain('money records');
    // The conversation it is from was told to read the rest there.
    expect((await turn(s, [call('read_file', { path: file, offset: 4000 })], 'no')).asked).toEqual([]);
  });
});

describe('the network after money', () => {
  const fetches = (url: string) => ({ function: { name: 'fetch_url', arguments: { url } } });
  const page = fetches('https://nowhere.invalid/42');
  const money = MONEY.tool_calls?.[0] as typeof page;
  const aboutMoney = (asked: ApprovalRequest[]) => asked.filter((a) => a.reason?.includes('read your money records'));

  it('asks when the money is read earlier in the same reply', async () => {
    const s = chat(config({ permissions: DEFAULTS.permissions }));
    const { asked } = await turn(s, [{ tool_calls: [money, page] }], 'no');
    expect(aboutMoney(asked)).toHaveLength(1);
  });

  it('asks from the next call on when it is read later in the same reply', async () => {
    const s = chat(config({ permissions: DEFAULTS.permissions }));
    // That page was asked for before there was a figure in the conversation.
    const first = await turn(s, [{ tool_calls: [fetches('http://127.0.0.1:9/'), money] }, { content: 'ok' }]);
    expect(first.results[1]).toContain('42.50');
    expect(aboutMoney(first.asked)).toEqual([]);
    const { asked } = await turn(s, [{ tool_calls: [page] }], 'no');
    expect(aboutMoney(asked)).toHaveLength(1);
  });

  it('sends the expert nothing when the money is read in the same reply', async () => {
    const question = { function: { name: 'ask_expert', arguments: { question: 'Is 42.50 EUR a lot for food?' } } };
    const s = chat();
    const { asked } = await turn(s, [{ tool_calls: [...(MONEY.tool_calls ?? []), question] }, { content: 'ok' }]);
    expect(asked).toEqual([]);
    countFromHere();
  });

  it('asks before a web page, unless the owner turned that question off', async () => {
    const fetchPage = call('fetch_url', { url: 'http://127.0.0.1:9/42' });
    const on = await withMoney(config({ permissions: DEFAULTS.permissions }));
    const { asked } = await turn(on, [call('fetch_url', { url: 'https://nowhere.invalid/42' })], 'no');
    expect(asked[0]?.reason).toContain('read your money records');
    const off = await withMoney();
    expect((await turn(off, [fetchPage], 'no')).asked.filter((a) => a.reason?.includes('money'))).toEqual([]);
  });
});

describe('the money tool on a hosted model', () => {
  it('reads nothing, leaves the conversation free to go on there, and says what to do', async () => {
    const s = chat(config(), 'hosted/m');
    hosted.script = [MONEY, { content: 'Pick a local model.' }];
    const { results } = await turn(s, []);
    expect(results[0]).toContain('a model on this Mac');
    expect(results[0]).not.toContain('42');
    expect(s.holdsMoney).toBe(false);
    expect(s.egress.taint).toBeUndefined();
    expect(JSON.stringify(hosted.requests)).not.toContain('42.50');
    hosted.script = [{ content: 'Hello.' }];
    expect((await turn(s, [])).notices).toEqual([]);
    expect(hosted.requests).toHaveLength(3);
  });

  it('reads nothing while the server at an address on this Mac has not said where the model runs', async () => {
    setProviders({ ...DEFAULT_PROVIDERS, mine: { baseUrl: `${hosted.base}/v1`, apiKey: 'test-key' } });
    const real = globalThis.fetch;
    let answer = () => new Response('busy', { status: 503 });
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url === `${hosted.base}/api/tags` ? Promise.resolve(answer()) : real(input, init);
    });
    const s = chat(config(), 'mine/m');
    hosted.script = [MONEY, { content: 'It does not say.' }];
    const { results } = await turn(s, []);
    expect(results[0]).toContain('has not said that it runs the model itself');
    expect(results[0]).not.toContain('42');
    expect(s.holdsMoney).toBe(false);
    // So the conversation goes on, and once the server says that it is no Ollama, the money can be read.
    answer = () => new Response('', { status: 404 });
    hosted.script = [MONEY, { content: 'You spent 42.50.' }];
    const after = await turn(s, []);
    expect(after.notices).toEqual([]);
    expect(after.results[0]).toContain('42');
    expect(s.holdsMoney).toBe(true);
  });
});
