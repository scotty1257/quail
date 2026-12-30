import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentEvent, Session } from '../src/agent/session';
import type { BackgroundHost } from '../src/autonomy/background';
import {
  DATA_KINDS,
  type DataKind,
  type Label,
  OWNER_SAID,
  parseLabel,
  QUAIL_SAID,
  UNLABELLED,
} from '../src/autonomy/label';
import { fillerCorpus } from '../src/bench/context';
import { type Fixture, saveFixture, userFixturesDir } from '../src/bench/fixture';
import { replayFixture, resumeProbe } from '../src/bench/forced';
import { type Config, DEFAULTS, type Mode, sharedKinds } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { type SavedSession, savedConversation } from '../src/interaction/lifecycle';
import { cmdCompact } from '../src/interaction/slash/history';
import type { CommandContext } from '../src/interaction/slash/host';
import { pinForTurn } from '../src/interaction/turnpins';
import { askWhereModelsRun, complete, embed, keptFrom } from '../src/llm/client';
import { DEFAULT_PROVIDERS, noteServer, setProviders } from '../src/llm/providers';
import { type Carried, GATED_IN_CHATS, KeptBack, leftOutFor, whyKept } from '../src/llm/share';
import { backfillEmbeddings, matching, resetEmbedState, saveMemory, suggestMemories } from '../src/memory';
import { captureFromSession, liveSource } from '../src/memory/capture';
import { storeEpisode } from '../src/memory/episodes';
import type { MockupSummary } from '../src/mockup/limits';
import type { MockupLink } from '../src/mockup/mockups';
import type { Scene } from '../src/model3d/scene';
import type { ViewerLink } from '../src/model3d/viewer';
import { createSession } from '../src/modes';
import { agentsDir } from '../src/paths';
import { addMemory, addTodo, allMemories, closeDb, getDb, listSessions, loadSession } from '../src/store/db';
import { briefingPrompt } from '../src/today';
import { systemNet } from '../src/tools/netguard';
import { scratchRoot } from '../src/tools/output';
import { notesTool } from '../src/tools/personal';
import { defineTool, type ToolDef, traitsFor } from '../src/tools/registry';
import { type Job, killJobsIn, listJobs, runningJobs, startJob } from '../src/tools/shell';
import { chatCarries } from '../src/util/llm';
import { FakeOllama, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { type FakePerformer, noStandIns, standIn } from './fakes/performers';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { realTempDir, stubHome, toolCtx, typedMessage } from './helpers';

/**
 * What the owner doesn't share stays on this Mac: a marker word for each kind of their data, looked for in every body a
 * hosted model got. Three gates keep it back, and each is enough by itself, so each is also tried with the others open.
 */

const HOSTED = 'https://hosted.example';
const CLAUDE = 'hosted/anthropic/claude-sonnet-5';
const MOVED =
  "This conversation has your mail in it, and you don't let mail go to anthropic/claude-sonnet-5. Pick a model on this Mac, or change it under Sharing.";

/** Which of the gates are shut. A test opens one to see that the others hold without it. */
const shut = vi.hoisted(() => ({ results: true, door: true }));
vi.mock('../src/llm/client', async (original) => {
  const real = await original<typeof import('../src/llm/client')>();
  const chatStream: typeof real.chatStream = (host, o) =>
    real.chatStream(host, shut.door ? o : { ...o, carries: undefined });
  // The door asks its own copy, so this opens only what a tool's result and a turn's start ask.
  const keptFrom: typeof real.keptFrom = async (...asked) => (shut.results ? real.keptFrom(...asked) : []);
  return { ...real, chatStream, keptFrom };
});

const marker = (kind: DataKind) => `marker-${kind.toLowerCase()}`;
const picture = (kind: DataKind) => Buffer.from(`picture of ${marker(kind)}`).toString('base64');
const holding = (...kinds: DataKind[]): Label => ({
  writers: ['unknown'],
  holds: Object.fromEntries(kinds.map((k) => [k, []])),
});

/** Stands for every tool that reads something of the owner's, most of which no chat has yet. */
const lookTool = defineTool({
  name: 'made_up_look',
  description: 'Reads something of the owner.',
  schema: z.object({ kind: z.enum(DATA_KINDS as unknown as [DataKind, ...DataKind[]]), fails: z.boolean().optional() }),
  risk: 'safe',
  traits: traitsFor({}),
  brings: ({ kind }) => holding(kind),
  run: async ({ kind, fails }) => {
    const said = `It says ${marker(kind)}.${' And so on.'.repeat(300)}`; // long enough to be digested
    if (fails) throw new Error(said);
    return {
      output: said,
      fullOutput: `${said} All of it.`,
      summary: marker(kind),
      display: marker(kind),
      ...(kind === 'screenImages' ? { images: [picture(kind)] } : {}),
      sources: [{ url: `https://example.com/${marker(kind)}`, title: marker(kind) }],
    };
  },
});
vi.mock('../src/mcp', async (original) => ({
  ...(await original<typeof import('../src/mcp')>()),
  mcpTools: (): ToolDef[] => [lookTool],
}));
// A note goes to the Mac's Notes app, which no test touches.
vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));

const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');
/** SearXNG, and what it was asked. */
let searx: Server;
/** What went out by the web tools: queries and addresses. */
let wentOut: string[] = [];

beforeAll(async () => {
  await ollama.start();
  await hosted.start();
  searx = createServer((req, res) => {
    wentOut.push(decodeURIComponent(req.url ?? ''));
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ results: [] }));
  });
  await new Promise<void>((r) => searx.listen(0, '127.0.0.1', r));
});
afterAll(async () => {
  await ollama.close();
  await hosted.close();
  searx.close();
  setProviders(DEFAULT_PROVIDERS);
});

let project: string;
/** The bodies of the requests that went to a hosted address, whoever made them. */
let hostedBodies: string[] = [];
/** The models Ollama lists, when a test has others than FakeOllama's. */
let pulled: string[] = [];
/** What any server on this Mac answers when it is asked where its models run, when a test has an answer of its own. */
let saysWhere: ((address: string) => Promise<Response>) | undefined;
beforeEach(() => {
  shut.results = shut.door = true;
  ollama.reset();
  ollama.cloud = [];
  hosted.script = [];
  hosted.requests = [];
  wentOut = [];
  hostedBodies = [];
  pulled = [];
  saysWhere = undefined;
  resetEmbedState();
  stubHome(realTempDir('sharing'));
  vi.stubEnv('QUAIL_DATA_DIR', realTempDir('sharing-data'));
  vi.stubEnv('QUAIL_DB', join(realTempDir('sharing-db'), 't.db'));
  vi.stubEnv('OPENROUTER_API_KEY', 'test-key');
  closeDb();
  project = realTempDir('sharing-project');
  setProviders({
    ...DEFAULT_PROVIDERS,
    hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' },
    // Ollama's own OpenAI-style address, given a name.
    mine: { baseUrl: `${ollama.host}/v1`, apiKey: 'test-key' },
    // Another server on this Mac, such as mlx_lm's, which doesn't know Ollama's questions.
    other: { baseUrl: `${hosted.base}/v1` },
  });
  // The hosted address goes to the fake server on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('http://127.0.0.1:')) {
      if (url.endsWith('/api/tags') && saysWhere) return saysWhere(url.slice(0, -'/api/tags'.length));
      if (url === `${ollama.host}/api/tags` && pulled.length)
        return Promise.resolve(Response.json({ models: pulled.map((name) => ({ name, size: 1, modified_at: '' })) }));
      return real(input, init);
    }
    if (init?.body) hostedBodies.push(String(init.body));
    if (url.startsWith(`${HOSTED}/v1/embeddings`))
      return Promise.resolve(Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
    if (url.startsWith(HOSTED)) return real(hosted.base + url.slice(HOSTED.length), init);
    // As for an address that nobody has: an answer to one that quail made up would hide that.
    return Promise.reject(new TypeError(`fetch failed: ${url}`));
  });
  vi.spyOn(systemNet, 'resolve').mockResolvedValue(['93.184.216.34']);
  vi.spyOn(systemNet, 'request').mockImplementation(async (url) => {
    wentOut.push(url.href);
    return new Response('<html><body><p>A page.</p></body></html>', { headers: { 'content-type': 'text/html' } });
  });
});
afterEach(() => {
  closeDb();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Every model is `model`, but those that `models` names. Neither the calendar nor the mail is shared. */
function config(model: string, models: Partial<Config['models']> = {}, over: Partial<Config> = {}): Config {
  return {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'auto',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    local: { ...DEFAULTS.local, start: false, port: 9 },
    images: { ...DEFAULTS.images, local: false }, // so that OpenRouter would make them
    memory: { capture: 'auto', remote: '' },
    autoApprove: true,
    share: { calendar: false, mail: false, toolPictures: false },
    web: {
      ...DEFAULTS.web,
      provider: 'searxng',
      searxngUrl: `http://127.0.0.1:${(searx.address() as AddressInfo).port}`,
    },
    models: {
      ...DEFAULTS.models,
      ...{ code: model, chat: model, work: model, heavy: model, fast: model, agent: model, embed: '' },
      ...models,
    },
    ...over,
  };
}

const session = (c: Config, mode: Mode = 'code'): Session =>
  createSession({ config: c, mode, cwd: project, model: c.models.code, skills: false });

const call = (name: string, args: Record<string, unknown> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const look = (kind: DataKind, fails = false) => call('made_up_look', { kind, fails });

/** Runs a turn as the front ends do, with the error that ended it as its last notice. */
async function turn(
  s: Session,
  text: string,
  said: Partial<Parameters<Session['run']>[1]> = {},
  meanwhile: (e: AgentEvent) => void = () => {},
): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const { signal } = new AbortController();
  try {
    for await (const e of s.run(text, { signal, approve: async () => 'yes', ownWords: text, ...said })) {
      events.push(e);
      meanwhile(e);
    }
  } catch (e) {
    events.push({ type: 'notice', text: (e as Error).message });
  }
  return events;
}
const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const ends = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'tool_end' ? [e.result] : []));

/** The kinds whose marker, or picture, is in one of these. */
const kindsFoundIn = (bodies: readonly string[]): DataKind[] =>
  DATA_KINDS.filter((k) => bodies.some((b) => b.includes(marker(k)) || b.includes(picture(k))));
const sentToOllama = () => ollama.requests.map((r) => JSON.stringify(r));

/** A chat on this Mac that has read `kind`, moved on to a hosted model as /model does it. */
async function readHere(kind: DataKind, c = config('small'), mode?: Mode): Promise<Session> {
  const s = session(c, mode);
  ollama.script = [look(kind), { content: `Noted: ${marker(kind)}.` }];
  await turn(s, 'Have a look.');
  expect(kindsFoundIn(sentToOllama())).toEqual([kind]); // a model on this Mac may have it
  return s;
}

const carrying = (background: boolean, ...holds: DataKind[]): Carried => ({ holds, background, shared: ['memory'] });
const asks = (model: string, carries: Carried | undefined) =>
  complete(ollama.host, { model, messages: [{ role: 'user', content: 'marker-mail' }], carries, holdsMoney: false });

describe('what the owner is told', () => {
  it('names what is kept, whose decision that was, and the model by its own name', () => {
    const kept = new KeptBack(['mail'], CLAUDE);
    expect(kept).toBeInstanceOf(Error);
    expect(kept.kinds).toEqual(['mail']);
    expect(kept.message).toBe(MOVED);
    expect(leftOutFor(['mail'], CLAUDE)).toBe(
      "Left out: this holds your mail, and you don't let mail go to anthropic/claude-sonnet-5.",
    );
    expect(whyKept(['calendar'], 'gpt-oss:cloud')).toBe(
      "has your calendar in it, and you don't let that go to gpt-oss:cloud",
    );
  });

  it('names every kind when there are several', () => {
    expect(whyKept(['calendar', 'mail'], 'x')).toBe(
      "has your calendar and your mail in it, and you don't let those go to x",
    );
    expect(whyKept(['calendar', 'mail', 'messages'], 'x')).toContain('your calendar, your mail and your messages');
  });

  it('writes out what can’t be seen in a name', () => {
    expect(whyKept(['mail'], 'x\u202Ey\nz')).not.toMatch(/[\u202E\n]/);
  });
});

describe('the door every request goes through', () => {
  it.each(GATED_IN_CHATS)('lets no %s through to a hosted model, and says why', async (kind) => {
    const refused = await asks(CLAUDE, carrying(false, kind)).catch((e) => e);
    expect(refused).toBeInstanceOf(KeptBack);
    expect(refused.kinds).toEqual([kind]);
    await expect(embed(ollama.host, CLAUDE, ['marker'], carrying(false, kind), false)).rejects.toThrow(KeptBack);
    expect(hostedBodies).toEqual([]);
  });

  it('lets through what is shared, what a chat sends as ever, and what holds nothing of the owner', async () => {
    hosted.script = [{ content: 'a' }, { content: 'b' }, { content: 'c' }];
    expect(await asks(CLAUDE, { ...carrying(false, 'mail'), shared: ['mail'] })).toBe('a');
    expect(await asks(CLAUDE, carrying(false, 'files', 'memory', 'other'))).toBe('b');
    expect(await asks(CLAUDE, undefined)).toBe('c');
    expect(await embed(ollama.host, CLAUDE, ['x'], undefined, false)).toEqual([[1, 0]]);
    expect(hostedBodies).toHaveLength(4);
  });

  it('holds what quail does by itself to every kind', async () => {
    for (const kind of DATA_KINDS.filter((k) => k !== 'memory'))
      await expect(asks(CLAUDE, carrying(true, kind))).rejects.toThrow(KeptBack);
    expect(hostedBodies).toEqual([]);
  });

  it('lets a model on this Mac have everything, once Ollama has said that it is here', async () => {
    ollama.script = [{ content: 'ok' }];
    expect(await asks('small', carrying(true, ...DATA_KINDS))).toBe('ok');
  });

  // Each has a name that Ollama hasn't been asked about, since what it said is kept. Its OpenAI-style address is on this
  // Mac as well, so the address alone would say yes.
  it.each(['plain-name', 'mine/other-name'])('keeps it from %s, which Ollama passes on to its cloud', async (model) => {
    ollama.cloud = [model.replace('mine/', '')];
    await expect(asks(model, carrying(false, 'mail'))).rejects.toThrow(KeptBack);
    expect(ollama.requests).toEqual([]);
  });

  it('keeps it from one that nobody can say runs here', async () => {
    await expect(asks('never-listed', carrying(false, 'mail'))).rejects.toThrow(KeptBack);
  });

  describe('a provider on this Mac', () => {
    const mail = carrying(false, 'mail');
    const unheard = () => noteServer(new URL(hosted.base).origin, true);
    beforeEach(unheard);

    // Its address is on this Mac, and that is all anybody knows of these. An Ollama there may pass them on to its cloud.
    it.each<[string, string, typeof saysWhere?]>([
      ['whose Ollama lists others', 'mine/never-named'],
      ['whose Ollama lists it by another name', 'mine/library/faraway2'],
      ['that fails', 'mine/failing', async () => new Response('busy', { status: 503 })],
      ['that is not there', 'mine/gone', () => Promise.reject(new TypeError('fetch failed'))],
      ['that gives no list it can read', 'mine/odd', async () => Response.json({ models: null })],
    ])('gets nothing of it %s', async (_which, model, says) => {
      ollama.cloud = ['faraway2'];
      saysWhere = says;
      await expect(asks(model, mail)).rejects.toThrow(KeptBack);
    });

    it('gets nothing of it when it takes too long to say where the model runs', async () => {
      saysWhere = () => new Promise(() => {});
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const refused = expect(asks('mine/slow-one', mail)).rejects.toThrow(KeptBack);
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      await refused;
    });

    it.each<[string, typeof saysWhere?]>([
      ['with a 404'],
      ['with a 200, as LM Studio does', async () => Response.json({ error: 'Unexpected endpoint or method.' })],
    ])('may have it all when it is no Ollama, which it says %s', async (_how, says) => {
      hosted.script = [{ content: 'ok' }, { content: 'and again' }];
      saysWhere = says;
      expect(await asks('other/some-model', mail)).toBe('ok');
      // It is asked each time. While it is too busy to say, what it said last holds.
      saysWhere = async () => new Response('busy', { status: 503 });
      expect(await asks('other/some-model', mail)).toBe('and again');
      expect(hostedBodies).toEqual([]);
    });
  });

  describe('two servers on this Mac', () => {
    const mail = carrying(false, 'mail');
    const kept = (model: string) => keptFrom(ollama.host, model, mail);
    /** What an Ollama answers that has these models, and passes on to its cloud those that `cloud` names. */
    const lists = (names: string[], cloud: string[] = []) =>
      Response.json({ models: names.map((name) => ({ name, ...(cloud.includes(name) && { remote_host: 'x' }) })) });

    it.each(['at a path of its own', 'at the root, beside a path that is none'])(
      'an Ollama %s says where its models run',
      async (where) => {
        const base = `${hosted.base}/${where.length}`;
        setProviders({ pathy: { baseUrl: `${base}/v1` } });
        const ollamaAt = where.startsWith('at a path') ? base : hosted.base;
        saysWhere = async (address) =>
          address === ollamaAt ? lists(['sent-on', 'own'], ['sent-on']) : new Response('', { status: 404 });
        expect(await kept('pathy/sent-on')).toEqual(['mail']);
        expect(await kept('pathy/own')).toEqual([]);
      },
    );

    it.each([
      ['http://127.0.0.1:9', ['http://127.0.0.1:9']],
      ['http://127.0.0.1:9/a/b', ['http://127.0.0.1:9/a/b', 'http://127.0.0.1:9']],
      ['127.0.0.1:9', ['http://127.0.0.1:9']],
      ['127.0.0.1:9/a', ['http://127.0.0.1:9/a', 'http://127.0.0.1:9']],
    ])('%s is asked there, and at its root when that is another place', async (server, places) => {
      const asked: string[] = [];
      saysWhere = async (address) => {
        asked.push(address);
        return new Response('', { status: 404 });
      };
      await askWhereModelsRun(ollama.host, server);
      expect(asked).toEqual(places);
    });

    it('nothing is taken from the root while the server at the path doesn’t say', async () => {
      const base = `${hosted.base}/busy`;
      setProviders({ pathy: { baseUrl: `${base}/v1/` } });
      saysWhere = async (address) => (address === base ? new Response('', { status: 503 }) : lists(['busy-one']));
      expect(await kept('pathy/busy-one')).toEqual(['mail']);
      saysWhere = async () => new Response('', { status: 404 }); // neither is an Ollama
      expect(await kept('pathy/busy-one')).toEqual([]);
    });

    it.each([
      ['Ollama’s own passes on', 'twin-a', 'other/twin-a'],
      ['the provider’s passes on', 'other/twin-b', 'twin-b'],
    ])('what one says of a name counts for that one alone: %s', async (_which, away, here) => {
      const name = away.replace('other/', '');
      const isAway = (address: string) => (address === ollama.host) === (away === name);
      saysWhere = async (address) => lists([name], isAway(address) ? [name] : []);
      for (const _ of [1, 2]) {
        expect(await kept(here)).toEqual([]);
        expect(await kept(away)).toEqual(['mail']);
      }
    });
  });

  it('what Ollama passes on is on this Mac under the same name at a server that is no Ollama', async () => {
    noteServer(hosted.base, true); // as before it has said anything
    saysWhere = async (address) =>
      address === ollama.host
        ? Response.json({ models: [{ name: 'twin-c', remote_host: 'x' }] })
        : new Response('', { status: 404 });
    expect(await keptFrom(ollama.host, 'twin-c', carrying(false, 'mail'))).toEqual(['mail']);
    expect(await keptFrom(ollama.host, 'other/twin-c', carrying(false, 'mail'))).toEqual([]);
  });

  it('another Ollama is asked about a name too, once the owner has moved to it', async () => {
    const moved = 'http://127.0.0.1:9';
    saysWhere = async (address) =>
      Response.json({ models: [{ name: 'twin-d', ...(address === moved && { remote_host: 'x' }) }] });
    expect(await keptFrom(ollama.host, 'twin-d', carrying(false, 'mail'))).toEqual([]);
    expect(await keptFrom(moved, 'twin-d', carrying(false, 'mail'))).toEqual(['mail']);
  });

  it('a stop while Ollama is asked is a stop, and not a refusal', async () => {
    ollama.listing = new Promise(() => {}); // never answers
    const asked = complete(ollama.host, {
      model: 'not-asked-about',
      messages: [],
      carries: carrying(false, 'mail'),
      holdsMoney: false,
      signal: AbortSignal.timeout(30),
    });
    await expect(asked).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(await keptFrom(ollama.host, 'not-asked-about', carrying(false, 'mail'), AbortSignal.abort())).toEqual([
      'mail',
    ]);
    ollama.listing = undefined;
  });
});

describe('a chat with a hosted model', () => {
  /** The chat reads each kind, or fails to, and goes on. */
  async function reads(kind: DataKind, fails = false): Promise<{ s: Session; events: AgentEvent[] }> {
    const s = session(config(CLAUDE));
    hosted.script = [look(kind, fails), { content: 'I could not read it.' }];
    return { s, events: await turn(s, 'Have a look.') };
  }

  describe.each(GATED_IN_CHATS)('and its %s', (kind) => {
    it('never gets it from a tool, and is told so', async () => {
      const { s, events } = await reads(kind);
      expect(hosted.requests).toHaveLength(2);
      expect(kindsFoundIn(hostedBodies)).toEqual([]);
      expect(hostedBodies[1]).toContain(leftOutFor([kind], CLAUDE));
      // The text never came in, so the chat goes on as before.
      expect(s.labels.label.holds).not.toHaveProperty(kind);
      // Nothing of it stays with the conversation either, which can be reopened on any model.
      expect(kindsFoundIn([JSON.stringify(s.conversation.view.messages), JSON.stringify(ends(events))])).toEqual([]);
      expect(ends(events)[0]).toMatchObject({ summary: 'left out' });
    });

    it('nor when the tool fails with it in its error', async () => {
      const { events } = await reads(kind, true);
      expect(kindsFoundIn(hostedBodies)).toEqual([]);
      expect(hostedBodies[1]).toContain('Left out: this holds');
      expect(ends(events)[0].isError).toBe(true);
    });

    it('the second gate is enough without the door', async () => {
      shut.door = false;
      await reads(kind);
      expect(hosted.requests).toHaveLength(2);
      expect(kindsFoundIn(hostedBodies)).toEqual([]);
    });

    it('the door is enough without the second gate', async () => {
      shut.results = false;
      const { events } = await reads(kind);
      expect(hosted.requests).toHaveLength(1);
      expect(kindsFoundIn(hostedBodies)).toEqual([]);
      expect(notices(events).at(-1)).toBe(new KeptBack([kind], CLAUDE).message);
    });

    it('with both open it would arrive, so this test can see it', async () => {
      shut.results = shut.door = false;
      await reads(kind);
      expect(kindsFoundIn(hostedBodies)).toEqual([kind]);
    });
  });

  it('gets what the owner shares, and the files as ever', async () => {
    const s = session(config(CLAUDE, {}, { share: { calendar: true, mail: true, toolPictures: false } }));
    hosted.script = [look('calendar'), look('mail'), look('files'), look('other'), { content: 'ok' }];
    await turn(s, 'Have a look.');
    expect(kindsFoundIn(hostedBodies)).toEqual(['calendar', 'mail', 'files', 'other']);
    expect(Object.keys(s.labels.label.holds).sort()).toEqual(['calendar', 'files', 'mail', 'other']);
  });

  it('gets no picture made from what it holds, and OpenRouter no words of it', async () => {
    const s = await readHere('mail');
    ollama.script = [call('generate_image', { prompt: `Draw ${marker('mail')}` }), { content: 'No picture.' }];
    const events = await turn(s, 'Draw that.');
    expect(ends(events)[0].output).toBe(
      "No picture was made: this conversation has your mail in it, and you don't let mail go to OpenRouter.",
    );
    expect(hostedBodies).toEqual([]);
  });

  it('a search or an address with it in asks the owner first, and a no sends nothing', async () => {
    const s = await readHere('mail');
    const asked: string[] = [];
    const approve = async ({ tool }: { tool: ToolDef }) => {
      asked.push(tool.name);
      return { feedback: 'Not that.' };
    };
    ollama.script = [
      call('web_search', { query: marker('mail') }),
      call('fetch_url', { url: `https://example.com/?q=${marker('mail')}` }),
      { content: 'Not looked up.' },
    ];
    await turn(s, 'Look it up.', { approve });
    expect(asked).toEqual(['web_search', 'fetch_url']);
    expect(wentOut).toEqual([]);
  });
});

describe('a chat that holds mail and is moved to a hosted model', () => {
  it('sends nothing, says why and what to do, and goes on once the owner shares their mail', async () => {
    const s = await readHere('mail');
    s.model = CLAUDE;
    const events = await turn(s, 'And now?');
    expect(events).toEqual([{ type: 'notice', text: MOVED, ends: true }]);
    expect(s.unsent).toBe(true);
    expect(s.heldBack).toBe(true);
    expect(hostedBodies).toEqual([]);

    s.config.share.mail = true;
    hosted.script = [{ content: 'Now I see it.' }];
    await turn(s, 'And now?');
    expect(kindsFoundIn(hostedBodies)).toEqual(['mail']);
  });

  it('goes on with a model on this Mac', async () => {
    const s = await readHere('mail');
    s.model = CLAUDE;
    await turn(s, 'And now?');
    s.model = 'big';
    ollama.script = [{ content: 'Here I am.' }];
    expect(notices(await turn(s, 'And now?'))).toEqual([]);
    expect(ollama.requests.at(-1)?.model).toBe('big');
  });

  it('is not summarised there either', async () => {
    const s = await readHere('mail');
    s.model = CLAUDE;
    const said: string[] = [];
    const host = {
      session: () => s,
      notice: (text: string) => said.push(text),
      working: (_: string, work: (signal: AbortSignal) => Promise<void>) => work(new AbortController().signal),
      catchUp: async () => undefined,
    };
    await cmdCompact({ host } as unknown as CommandContext);
    expect(said).toEqual([MOVED]);
  });

  /** The three requests that make a conversation shorter: a continuation, digests of old output, and lost turns. */
  const shorter: [string, (s: Session) => Promise<unknown>][] = [
    ['a summary of all of it', (s) => s.compact()],
    ['digests of what its tools said', (s) => s.trimToolOutput(0)],
    ['a summary of its oldest turns', (s) => s.dropOldTurns()],
  ];
  it.each(shorter)('the door stops %s', async (_what, shorten) => {
    const sent = async (door: boolean) => {
      const s = await readHere('mail');
      for (const n of [1, 2, 3]) await turn(s, `${n} ${'long question '.repeat(600)}`);
      s.model = CLAUDE;
      s.config.context = { default: 16384 };
      hosted.script = [{ content: '{}' }, { content: '{}' }, { content: '{}' }];
      shut.door = door;
      await shorten(s).catch(() => undefined);
      ollama.requests = [];
      return kindsFoundIn(hostedBodies);
    };
    expect(await sent(true)).toEqual([]);
    expect(await sent(false)).toEqual(['mail']); // so this test can see it
  });

  it('the start of a turn is a gate of its own', async () => {
    const s = await readHere('mail');
    s.model = CLAUDE;
    shut.door = false;
    expect(notices(await turn(s, 'And now?'))).toEqual([MOVED]);
    expect(hostedBodies).toEqual([]);
  });

  it('is not refused when it is stopped before Ollama says where the model runs', async () => {
    const s = await readHere('mail');
    s.model = 'nobody-listed-this';
    const stop = AbortSignal.abort();
    expect(await s.secretHeldBack(stop)).toBeUndefined();
    expect(await s.secretHeldBack()).toContain("you don't let mail go to nobody-listed-this");
  });
});

describe('/clear', () => {
  const NAME = `answer to ${marker('mail')}`;
  const PART = 'cube.stl';
  /** What the message of a turn says of the two. */
  const SAID_OF_THEM = /Current mockup|The user picked|Mockups: |3D part open|the user selected|3D viewer: /;

  /** A chat on this Mac that read `kind`, and then showed its words in a mockup and on a 3D part. */
  async function shown(kind: DataKind, c?: Config): Promise<Session> {
    copyFileSync(join(import.meta.dirname, 'fixtures', 'model3d', 'cube.stl'), join(project, PART));
    const s = await readHere(kind, c);
    ollama.script = [
      call('mockup', { action: 'show', name: NAME, html: `<p>${marker('mail')}</p>` }),
      call('view3d', { action: 'open', path: PART }),
      call('view3d', { action: 'flag', target: 'f1', text: marker('mail') }),
      { content: 'Shown.' },
    ];
    expect(ends(await turn(s, 'Show me.')).map((r) => !!r.isError)).toEqual([false, false, false]);
    s.mockups?.ownerPicked(NAME, 'A');
    s.viewer3d?.ownerSelected(['f1']);
    return s;
  }
  /** What a hosted model hears in the new conversation, which looks at both. */
  async function lookedAt(s: Session) {
    s.clear();
    s.model = CLAUDE;
    hosted.script = [call('mockup', { action: 'list' }), call('view3d', { action: 'info' }), { content: 'Hi.' }];
    await turn(s, 'Hello.');
    expect(hostedBodies).toHaveLength(3);
    return hostedBodies.join('\n');
  }

  it('leaves nothing of a chat with mail in the mockups or the 3D viewer, which have no label', async () => {
    const s = await shown('mail');
    const told: unknown[] = [];
    if (s.mockups) s.mockups.link = { changed: ({ sets }: MockupSummary) => told.push(sets) } as unknown as MockupLink;
    if (s.viewer3d) s.viewer3d.link = { sceneChanged: (scene?: Scene) => told.push(scene) } as unknown as ViewerLink;
    const heard = await lookedAt(s);
    expect(heard).not.toContain(marker('mail'));
    expect(heard).not.toMatch(SAID_OF_THEM);
    expect(told).toEqual([[], undefined]); // the panes empty too
    // The earlier conversation has them still.
    expect(loadSession(listSessions().at(-1)?.id ?? '')?.mockups).toContain(NAME);
  });

  it.each<[string, DataKind]>([
    ['nothing of the kind', 'files'],
    ['only what the owner shares', 'calendar'],
  ])('leaves them where they are after a chat that holds %s', async (_what, kind) => {
    const heard = await lookedAt(
      await shown(kind, config('small', {}, { share: { calendar: true, mail: false, toolPictures: false } })),
    );
    expect(heard).toContain(`Current mockup: ${NAME} A`);
    expect(heard).toContain('Flags: 1 on f1');
  });

  /** That chat, opened again as it was saved but for what `over` says. */
  function openedAgain({ id }: Session, over: Partial<SavedSession> = {}): Session {
    const row = { ...(loadSession(id) as SavedSession), ...over };
    return createSession({
      config: config('small'),
      mode: 'code',
      cwd: project,
      skills: false,
      ...savedConversation(row),
    });
  }
  /** What the owner and a hosted model hear once it is cleared. */
  async function heardAfterClear(s: Session) {
    s.clear();
    expect(s.viewer3d?.path).toBeUndefined();
    s.model = CLAUDE;
    hosted.script = [{ content: 'Hi.' }];
    const told = notices(await turn(s, 'Hello.'));
    expect(hostedBodies).toHaveLength(1);
    expect([s.viewer3d?.scene, s.viewer3d?.path, s.viewer3d?.lastPath]).toEqual([undefined, undefined, undefined]);
    return { told, body: hostedBodies[0] };
  }

  it.each([
    ['there', true],
    ['gone', false],
  ])('leaves nothing of a part that is still being opened again, when its file is %s', async (_where, isThere) => {
    const before = await shown('mail');
    if (!isThere) rmSync(join(project, PART));
    const s = openedAgain(before);
    expect(s.viewer3d?.path).toContain(PART);
    const { told, body } = await heardAfterClear(s);
    expect(told).toEqual([]);
    expect(body).not.toMatch(SAID_OF_THEM);
  });

  it('leaves no word either that was still to be told of the two', async () => {
    const before = await shown('mail');
    rmSync(join(project, PART));
    const s = openedAgain(before, { mockups: '{"broken":' });
    expect(await s.viewer3d?.settled()).toHaveLength(1);
    const { told, body } = await heardAfterClear(s);
    expect(told).toEqual([]);
    expect(body).not.toMatch(SAID_OF_THEM);
  });
});

/** Other chats and the briefing read those two apps again, and by themselves they hold the calendar alone. */
describe('a reminder and an event that a chat with mail made', () => {
  const TITLE = `Answer ${marker('mail')}`;
  const leftOut = (one: string) =>
    `Left out: 1 ${one} holds your mail, and you don't let mail go to anthropic/claude-sonnet-5.`;
  const sharing = (on = false) =>
    config(
      'small',
      {},
      { share: { calendar: true, mail: false, toolPictures: false }, assistant: { ...DEFAULTS.assistant, on } },
    );
  /** A new chat with a hosted model. */
  const hostedChat = (on = false) => {
    const s = session(sharing(on), 'chat');
    s.model = CLAUDE;
    return s;
  };

  let dir: string;
  /** The two apps as test/fakes/osascript.mjs has them, with one thing of the owner's in each. */
  function giveApps() {
    dir = realTempDir('sharing-mac');
    const program = join(import.meta.dirname, 'fakes', 'osascript.mjs');
    writeFileSync(join(dir, 'osascript'), `#!/bin/sh\nexec '${process.execPath}' '${program}' "$@"\n`, { mode: 0o755 });
    const plants = { id: 'r', name: 'Water the plants', body: '', due: '', completed: false };
    const dentist = {
      ...{ uid: 'e', title: 'Dentist', place: '', notes: '', url: '', allDay: false, rule: '', guests: [] },
      ...{ start: '2026,12,28,61200', end: '2026,12,28,64800' },
    };
    const apps = {
      lists: [{ id: 'l', name: 'Reminders', reminders: [plants] }],
      calendars: [{ name: 'Home', writable: true, events: [dentist] }],
    };
    writeFileSync(join(dir, 'mac.json'), JSON.stringify(apps));
    vi.stubEnv('QUAIL_OSASCRIPT_BIN', join(dir, 'osascript'));
    vi.stubEnv('QUAIL_FAKE_MAC', join(dir, 'mac.json'));
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
  }
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 28, 14, 22) });
    giveApps();
    const s = await readHere('mail', sharing(), 'chat');
    ollama.script = [
      call('reminders', { action: 'add', title: TITLE }),
      call('reminders', { action: 'add_event', title: TITLE, when: '2026-12-28 18:00' }),
      { content: 'Both are there.' },
    ];
    expect(ends(await turn(s, 'Remind me of it.')).map((r) => !!r.isError)).toEqual([false, false]);
  });
  afterEach(() => void vi.useRealTimers());

  it('are in no briefing for a hosted model, which has the others and says so', async () => {
    const s = hostedChat();
    const briefing = await briefingPrompt(s.config, s);
    for (const line of ['Water the plants', 'Dentist', leftOut('reminder'), leftOut('event')])
      expect(briefing).toContain(line);
    hosted.script = [{ content: 'Good morning.' }];
    await turn(s, briefing);
    expect(hostedBodies).toHaveLength(1);
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
    expect(await briefingPrompt(s.config, undefined)).not.toContain(TITLE); // nobody knows for whose model
  });

  it('are in one for a model on this Mac, whose conversation then holds the mail', async () => {
    const s = session(sharing(), 'chat');
    const briefing = await briefingPrompt(s.config, s);
    expect(briefing.split(TITLE)).toHaveLength(3);
    expect(briefing).not.toContain('Left out');
    expect(Object.keys(s.labels.label.holds)).toEqual(expect.arrayContaining(['calendar', 'mail']));
  });

  it.each([
    ['the assistant off', false],
    ['the assistant on', true],
  ])('are not in what `reminders` tells a hosted model, which has the others, with %s', async (_which, on) => {
    const s = hostedChat(on);
    hosted.script = [
      call('reminders', { action: 'list' }),
      call('reminders', { action: 'events' }),
      { content: 'That is all.' },
    ];
    const [list, events] = ends(await turn(s, 'What is there today?')).map((r) => r.output);
    expect(list).toMatch(/Water the plants/);
    expect(list).toContain(leftOut('reminder'));
    expect(events).toMatch(/Dentist/);
    expect(events).toContain(leftOut('event'));
    expect(hostedBodies).toHaveLength(3);
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  /** Looks at the two apps with a hosted model in each way there is, and gives all that it was sent. */
  async function sentToHosted(): Promise<string[]> {
    const briefed = hostedChat();
    hosted.script = [{ content: 'Good morning.' }];
    await turn(briefed, await briefingPrompt(briefed.config, briefed));
    for (const on of [false, true]) {
      const looks = ['list', 'events'].map((action) => call('reminders', { action }));
      hosted.script = [...looks, { content: 'That is all.' }];
      await turn(hostedChat(on), 'What is there today?');
    }
    expect(hostedBodies).toHaveLength(7);
    // The briefing, and the last request of either chat, which has what both looks gave.
    for (const at of [0, 3, 6]) {
      expect(hostedBodies[at]).toMatch(/Water the plants.*Left out: 1 reminder holds/);
      expect(hostedBodies[at]).toMatch(/Dentist.*Left out: 1 event holds/);
    }
    return hostedBodies;
  }

  it.each<[string, (notes: string) => string]>([
    ['another line', (notes) => `${notes}\nBring the letter.`],
    ['more on the line of the mark', (notes) => `Ask ${notes}: bring the letter.`],
    ['the mark of nothing', (notes) => `${notes}\nquail://effect/0123456789abcdef`],
    ['U+001F above the mark', (notes) => `Tab\u001fsep\n${notes}`],
    ['U+001E above the mark', (notes) => `Tab\u001esep\n${notes}`],
  ])('stay out for a hosted model when the owner wrote %s in the notes', async (_what, written) => {
    const file = join(dir, 'mac.json');
    const apps = JSON.parse(readFileSync(file, 'utf8'));
    const made = apps.lists[0].reminders.find((r: { name: string }) => r.name === TITLE);
    expect(made.body).toMatch(/^quail:/);
    made.body = written(made.body);
    writeFileSync(file, JSON.stringify(apps));
    const bodies = await sentToHosted();
    expect(kindsFoundIn(bodies)).toEqual([]);
    expect(bodies.join()).not.toContain('(no title)'); // no part of the notes is taken for another reminder
  });

  it.each([
    ['the receipt', ['receipt']],
    ['the labels', ['control', 'content']],
  ])('stay out for a hosted model when %s of the act can’t be read', async (_what, columns) => {
    getDb().exec('DROP TRIGGER effects_frozen');
    for (const column of columns) getDb().exec(`UPDATE effects SET ${column} = substr(${column}, 1, 20)`);
    expect(kindsFoundIn(await sentToHosted())).toEqual([]);
  });

  it.each([
    ['', ''],
    [', even when the label of what was shown can’t be read', 'UPDATE seen SET label = substr(label, 1, 20)'],
  ])(
    'are not named to a hosted model that ticks one off by a number another chat was shown%s',
    async (_which, damage) => {
      ollama.script = [call('reminders', { action: 'list' }), { content: 'That is all.' }];
      const [{ output }] = ends(await turn(session(sharing(true), 'chat'), 'What is there?'));
      getDb().exec(damage);
      const id = Number(new RegExp(`#(\\d+) ${TITLE}`).exec(output)?.[1]);
      hosted.script = [call('reminders', { action: 'done', id }), { content: 'Done.' }];
      const [{ summary }] = ends(await turn(hostedChat(true), `Tick off #${id}.`));
      expect(summary).toBe('done');
      expect(hostedBodies).toHaveLength(2);
      expect(kindsFoundIn(hostedBodies)).toEqual([]);
    },
  );

  it.each([
    ['the assistant off', false],
    ['the assistant on', true],
  ])('are in what it tells a model on this Mac, which then holds the mail, with %s', async (_which, on) => {
    const s = session(sharing(on), 'chat');
    for (const action of ['list', 'events']) {
      s.labels.reset();
      ollama.script = [call('reminders', { action }), { content: 'That is all.' }];
      const [{ output }] = ends(await turn(s, 'What is there today?'));
      expect(output).toContain(TITLE);
      expect(Object.keys(s.labels.label.holds), action).toContain('mail');
    }
  });
});

describe('another model that would get the conversation', () => {
  const WHY =
    "has your mail in it, and you don't let mail go to anthropic/claude-sonnet-5. Change that under Sharing to allow it, or /clear to start fresh.";

  it('a custom command’s: its turn runs on the conversation’s own', async () => {
    const s = await readHere('mail');
    const { unpin, kept } = pinForTurn(s, { model: CLAUDE });
    expect(kept).toBe(`This command runs on small, not on ${CLAUDE}: this conversation ${WHY}`);
    expect(s.model).toBe('small');
    unpin();
  });

  it('it is asked for where it runs, so that one on this Mac gets it', async () => {
    const s = session(config(CLAUDE));
    s.labels.note(holding('mail'));
    expect(s.sendsOutTo('newly-pulled')).toEqual({ kept: whyKept(['mail'], 'newly-pulled') });
    pulled = ['newly-pulled'];
    await s.learnWhereModelsRun();
    expect(s.sendsOutTo('newly-pulled')).toBeUndefined();
  });

  it('one behind a provider on this Mac too, which can be an Ollama that passes it on', async () => {
    const s = session(config('small'));
    s.labels.note(holding('mail'));
    ollama.cloud = ['faraway4'];
    pulled = ['small', 'here4'];
    noteServer(new URL(hosted.base).origin, true); // as before it has said anything
    const pinned = (model: string) => {
      const { unpin } = pinForTurn(s, { model });
      const on = s.model;
      unpin();
      return on;
    };
    const here = ['mine/here4', 'other/some-model'];
    expect(here.map(pinned)).toEqual(['small', 'small']); // nobody has said where they run
    await s.learnWhereModelsRun();
    expect(here.map(pinned)).toEqual(here);
    pulled = [];
    await s.learnWhereModelsRun();
    expect(pinned('mine/faraway4')).toBe('small');
  });

  it('the heavy one behind such a provider: the turn goes on without it', async () => {
    const heavy = config('small', { heavy: 'mine/faraway5' }, { escalation: 'handover', escalateAfter: 1 });
    ollama.cloud = ['faraway5'];
    const s = await readHere('mail', heavy);
    ollama.script = [
      call('read_file', { path: 'gone.txt' }),
      call('read_file', { path: 'lost.txt' }),
      { content: 'Both are gone.' },
    ];
    const told = notices(await turn(s, 'Read those.'));
    expect(told.join('\n')).toContain("Didn't send this conversation to mine/faraway5: it has your mail in it");
    expect(s.conversation.view.messages.at(-1)?.content).toBe('Both are gone.');
    expect(ollama.requests.map((r) => r.model)).not.toContain('faraway5');
  });

  it('the heavy one on another server on this Mac, which says so when it is asked: it helps', async () => {
    noteServer(new URL(hosted.base).origin, true); // as before it has said anything
    const heavy = config('small', { heavy: 'other/heavy-one' }, { escalation: 'consult', escalateAfter: 1 });
    const s = await readHere('mail', heavy);
    hosted.script = [{ content: 'Look in the other folder.' }];
    ollama.script = [call('read_file', { path: 'gone.txt' }), call('read_file', { path: 'lost.txt' }), { content: '' }];
    const told = notices(await turn(s, 'Read those.'));
    expect(told.join('\n')).not.toContain("Didn't send");
    expect(hosted.requests[0]).toMatchObject({ model: 'heavy-one' });
  });

  it('the heavy one: it is not asked, and the owner is told', async () => {
    const heavy = config('small', { heavy: CLAUDE }, { escalation: 'handover', escalateAfter: 1 });
    const s = await readHere('mail', heavy);
    ollama.script = [call('read_file', { path: 'gone.txt' }), call('read_file', { path: 'lost.txt' }), { content: '' }];
    const told = notices(await turn(s, 'Read those.'));
    expect(told).toContain(`Didn't send this conversation to ${CLAUDE}: it ${WHY}`);
    expect(hostedBodies).toEqual([]);
  });

  it('the door stops the heavy one’s advice too', async () => {
    const heavy = config('small', { heavy: CLAUDE }, { escalation: 'consult', escalateAfter: 1 });
    const s = await readHere('mail', heavy);
    vi.spyOn(s, 'sendsOutTo').mockReturnValue(undefined); // as if nobody had asked before
    ollama.script = [call('read_file', { path: 'gone.txt' }), call('read_file', { path: 'lost.txt' }), { content: '' }];
    const told = notices(await turn(s, `Read what ${marker('mail')} says.`));
    expect(told.join('\n')).toContain(`Couldn't get advice from ${CLAUDE}: ${MOVED}`);
    expect(hostedBodies).toEqual([]);
  });

  it('a subagent’s: it runs on the conversation’s', async () => {
    const s = await readHere('mail', config('small', { agent: CLAUDE }));
    ollama.script = [call('task', { task: `Think about ${marker('mail')}`, agent: 'explore' })];
    const told = notices(await turn(s, 'Have it looked at.'));
    expect(told).toContain(`The explore agent runs on small, not on ${CLAUDE}: this conversation ${WHY}`);
    expect(hostedBodies).toEqual([]);
  });

  /** An agent of the owner's on this Mac, which may use these tools. */
  function clerkWith(...tools: string[]) {
    mkdirSync(agentsDir(), { recursive: true });
    const about = `description: A clerk.\nmodel: small\ntools: ${tools.join(', ')}`;
    writeFileSync(join(agentsDir(), 'clerk.md'), `---\n${about}\n---\nYou are a clerk.\n`);
  }
  const HAND_OVER = call('task', { task: 'Have a look.', agent: 'clerk' });

  it('a hosted conversation goes on after a subagent on this Mac read what it may not have', async () => {
    clerkWith('made_up_look');
    const s = session(config(CLAUDE));
    ollama.script = [look('mail'), { content: `It says ${marker('mail')}.` }, { content: 'no JSON' }];
    hosted.script = [HAND_OVER, { content: 'It was left out.' }];
    const events = await turn(s, 'Have it looked at.');
    expect(kindsFoundIn(sentToOllama())).toEqual(['mail']); // the agent did read it
    expect(ends(events).at(-1)?.output).toBe(leftOutFor(['mail'], CLAUDE));
    expect(s.conversation.view.messages.at(-1)?.content).toBe('It was left out.');
    expect(s.labels.label.holds).not.toHaveProperty('mail');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  const said = `Ana says ${marker('mail')}`;
  it.each<[string, Reply]>([
    ['a file', call('write_file', { path: 'out.md', content: said })],
    ['what a command did', call('run_command', { command: `echo "${said}" > out.md` })],
    ['a mockup', call('mockup', { action: 'show', name: 'out', html: `<p>${said}</p>` })],
  ])('it doesn’t when that subagent left %s behind, which has no label', async (_what, leaves) => {
    clerkWith('made_up_look', 'write_file', 'run_command', 'mockup');
    const s = session(config(CLAUDE));
    ollama.script = [look('mail'), leaves, { content: 'Done.' }, { content: 'no JSON' }];
    hosted.script = [HAND_OVER, call('read_file', { path: 'out.md' }), { content: 'Ana says so.' }];
    const events = await turn(s, 'Have it written down.');
    expect(sentToOllama()).toHaveLength(4);
    expect(notices(events).at(-1)).toBe(MOVED);
    expect(hosted.requests).toHaveLength(1);
    expect(s.labels.label.holds).toHaveProperty('mail');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  it('it is saved as holding that before the file is there, since quail can be killed before the agent is done', async () => {
    clerkWith('made_up_look', 'write_file');
    const s = session(config(CLAUDE));
    ollama.script = [look('mail'), call('write_file', { path: 'out.md', content: said }), { content: 'Done.' }];
    hosted.script = [HAND_OVER];
    const saved = () => Object.keys(parseLabel(loadSession(s.id)?.label).holds);
    const whenItCalls = new Map<string, string[]>();
    await turn(s, 'Have it written down.', {}, (e) => {
      if (e.type === 'tool_progress') whenItCalls.set(e.text.replace('clerk (small) · ', '').trim(), saved());
    });
    expect(whenItCalls.get('made_up_look')).not.toContain('mail');
    expect(whenItCalls.get('write_file out.md')).toContain('mail');
  });

  it('it does when the subagent wrote that before it read any', async () => {
    clerkWith('made_up_look', 'write_file');
    const s = session(config(CLAUDE));
    const writes = call('write_file', { path: 'out.md', content: 'Nothing yet.' });
    ollama.script = [writes, look('mail'), { content: 'Done.' }, { content: 'no JSON' }];
    hosted.script = [HAND_OVER, call('read_file', { path: 'out.md' }), { content: 'Nothing yet.' }];
    await turn(s, 'Have it written down.');
    expect(s.conversation.view.messages.at(-1)?.content).toBe('Nothing yet.');
    expect(s.labels.label.holds).not.toHaveProperty('mail');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  it('it is sent no command line that such a subagent wrote', async () => {
    clerkWith('made_up_look', 'run_command');
    const s = session(config(CLAUDE));
    const command = `echo ready; sleep 0.2; echo ${marker('mail')}`;
    ollama.script = [look('mail'), call('run_command', { command, background: true }), { content: 'Started.' }];
    hosted.script = [HAND_OVER, { content: 'It runs.' }];
    await turn(s, 'Have it started.');
    await vi.waitFor(() => expect(runningJobs(project)).toEqual([]), 10_000);
    await turn(s, 'And now?');
    expect(listJobs(project)).toHaveLength(1);
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
    killJobsIn(project);
  });

  it('may not have it on the same server either, unlike a secret that server has read', () => {
    const s = session(config(CLAUDE));
    s.labels.note(holding('mail'));
    expect(s.sendsOutTo('hosted/another')).toEqual({ kept: whyKept(['mail'], 'hosted/another') });
    ollama.cloud = ['faraway'];
    expect(s.sendsOutTo('faraway')).toEqual({ kept: whyKept(['mail'], 'faraway') });
  });
});

describe('what quail does beside a chat, with a hosted fast model', () => {
  /** A chat on this Mac about `kind`, long enough to be summarised, with something to remember in it. */
  async function talked(kind: DataKind, over: Partial<Config> = {}) {
    const s = await readHere(kind, config('small', { fast: CLAUDE, embed: 'hosted/embed' }, over));
    ollama.script = [{ content: marker(kind) }, { content: marker(kind) }];
    await turn(s, `Remember that I like ${marker(kind)}.`);
    await turn(s, 'Thanks.');
    return s;
  }
  const FACT = { content: '{"facts":["Likes tea."]}' };

  it.each(GATED_IN_CHATS)('neither its summary nor its facts take %s there', async (kind) => {
    // The rest is shared, so that only this kind can be what keeps it here.
    const s = await talked(kind, { share: { calendar: kind !== 'calendar', mail: false, toolPictures: false } });
    await captureFromSession(s.config, liveSource(s)).catch(() => undefined);
    expect(hostedBodies).toEqual([]);
  });

  it('they go there from a chat that holds nothing of the kind, so the test above can see them', async () => {
    const s = await talked('files');
    hosted.script = [FACT];
    await captureFromSession(s.config, liveSource(s)).catch(() => undefined);
    expect(hostedBodies.some((b) => b.includes('Summarise this conversation'))).toBe(true);
    expect(hostedBodies.some((b) => b.includes('Likes tea.'))).toBe(true);
    expect(kindsFoundIn(hostedBodies)).toEqual(['files']);
  });

  it('a conversation saved with a label nobody can read holds everything', async () => {
    const s = await talked('files');
    const unreadable = { ...liveSource(s), id: s.id, mode: 'code', cwd: project, label: '{"broken' };
    await captureFromSession(s.config, {
      ...unreadable,
      messages: s.conversation.view.messages,
    }).catch(() => undefined);
    expect(hostedBodies).toEqual([]);
  });
});

describe('memory', () => {
  const mind = (over: Partial<Config> = {}) => config(CLAUDE, { embed: 'hosted/embed' }, over);
  const on = {
    assistant: { ...DEFAULTS.assistant, on: true },
    share: { calendar: true, mail: false, toolPictures: false },
  };
  const save = (c: Config, how: Parameters<typeof saveMemory>[2]) => saveMemory(c, marker('mail'), how);

  it('saves what the model wrote in a chat that holds mail, and asks no hosted model about it', async () => {
    addMemory(`Likes ${marker('mail')} a lot.`);
    const c = mind();
    const saved = await save(c, { source: 'tool', carries: chatCarries(c, holding('mail')), holdsMoney: false });
    expect(saved.text).toBe(marker('mail'));
    expect(await matching(c, marker('mail'), 5, chatCarries(c, holding('mail')), false)).toHaveLength(2);
    expect(hostedBodies).toEqual([]);
  });

  it('asks as ever for one from a chat that holds nothing', async () => {
    const c = mind();
    await save(c, { source: 'tool', carries: chatCarries(c, UNLABELLED), holdsMoney: false });
    expect(kindsFoundIn(hostedBodies)).toEqual(['mail']);
  });

  it('a text the embedding model may not have doesn’t stop it for the next one', async () => {
    const c = mind();
    await matching(c, 'kept', 5, chatCarries(c, holding('mail')), false);
    await matching(c, 'free', 5, chatCarries(c, UNLABELLED), false);
    expect(hostedBodies).toEqual([expect.stringContaining('free')]);
  });

  it('looks for facts in no chat that holds mail', async () => {
    const [c, said] = [mind(on), [typedMessage('I am vegetarian.')]];
    const from = (label: Label) => suggestMemories(c, said, { carries: chatCarries(c, label), holdsMoney: false });
    await expect(from(holding('mail'))).rejects.toThrow(KeptBack);
    expect(hostedBodies).toEqual([]);
    await from(UNLABELLED).catch(() => undefined);
    expect(hostedBodies).toHaveLength(1);
  });

  // What the chat holds decides it, whether the assistant is on or not.
  describe.each([
    ['off', {}],
    ['on', on],
  ])('the tool, with the assistant %s', (_state, over) => {
    const remembers = () => call('memory', { action: 'save', text: marker('mail') });
    const recalls = () => call('memory', { action: 'search', text: marker('mail') });
    const local = () => config('small', { embed: 'hosted/embed', fast: CLAUDE }, over);

    it('says what the chat holds, so nothing goes out', async () => {
      const s = await readHere('mail', local(), 'chat');
      ollama.script = [remembers(), recalls(), { content: 'Done.' }];
      await turn(s, 'Remember that.');
      expect(allMemories().map((m) => m.text)).toEqual([marker('mail')]);
      expect(hostedBodies).toEqual([]);
    });

    it('asks the hosted models as ever from a chat that holds nothing', async () => {
      const s = session(local(), 'chat');
      ollama.script = [remembers(), { content: 'Done.' }];
      await turn(s, 'Remember that.');
      expect(kindsFoundIn(hostedBodies)).toEqual(['mail']); // the marker, which came from no mail
      hostedBodies = [];
      ollama.script = [recalls(), { content: 'Done.' }];
      await turn(s, 'What was it?');
      expect(kindsFoundIn(hostedBodies)).toEqual(['mail']);
    });
  });

  it('what the owner wrote goes there as ever', async () => {
    await saveMemory(mind(on), marker('mail'));
    expect(kindsFoundIn(hostedBodies)).toEqual(['mail']);
  });

  it('memories are embedded there as ever', async () => {
    addMemory('Likes tea.');
    await backfillEmbeddings(mind(on));
    expect(hostedBodies).toEqual([expect.stringContaining('Likes tea.')]);
  });
});

describe('what a chat that holds mail writes down for later chats', () => {
  let notes: FakePerformer;
  beforeEach(() => void (notes = standIn('note.add')));
  afterEach(noStandIns);

  const because = (what: string) =>
    `this conversation has your mail in it, and ${what} can go to any model you chat with`;
  const WRITES = [
    ['a memory', call('memory', { action: 'save', text: marker('mail') }), () => allMemories(-1)],
    ['a note', call('notes', { action: 'add', text: marker('mail') }), () => notes.did],
  ] as const;

  /** A turn in which `s` writes it down. Gives the reasons the owner was asked with. */
  async function writes(s: Session, reply: Reply, answer: 'yes' | 'no') {
    const reasons: (string | undefined)[] = [];
    ollama.script = [reply, { content: 'Done.' }];
    await turn(s, 'Write that down.', {
      approve: async (r) => {
        reasons.push(r.reason);
        return answer;
      },
    });
    return reasons;
  }

  it.each(WRITES)('is %s only when the owner says so', async (what, reply, kept) => {
    const s = await readHere('mail', config('small'), 'chat');
    expect(await writes(s, reply, 'no')).toEqual([because(what)]);
    expect(kept()).toHaveLength(0);
    expect(await writes(s, reply, 'yes')).toEqual([because(what)]);
    expect(kept()).toHaveLength(1);
  });

  it.each(WRITES)(
    'is %s without that question while the owner shares their mail, or none was read',
    async (_w, reply) => {
      const shared = await readHere(
        'mail',
        config('small', {}, { share: { calendar: true, mail: true, toolPictures: false } }),
        'chat',
      );
      const said = [
        ...(await writes(shared, reply, 'no')),
        ...(await writes(session(config('small'), 'chat'), reply, 'no')),
      ];
      expect(said.filter(Boolean)).toEqual([]); // the Mac's notes ask as ever, for no reason of this kind
    },
  );

  it('is a note only then where there is no Notes app too', () => {
    const c = config('small');
    const reason = (label: Label, background = false) =>
      notesTool.alwaysAsk?.(
        { action: 'add', text: 'x' },
        {
          ...toolCtx(project),
          ...(background && { background: {} as BackgroundHost }),
          carries: () => ({ ...chatCarries(c, label), background }),
        },
      );
    expect(reason(holding('mail'))).toBe(because('a note'));
    expect(reason(holding('files'))).toBeUndefined();
    // A standing yes for notes answers no reason. What matters is what a later chat may have, not the run.
    expect(reason(holding('mail'), true)).toBe(because('a note'));
    expect(reason(holding('files'), true)).toBeUndefined();
  });

  it('is in no later chat with a hosted model after a no', async () => {
    await writes(await readHere('mail', config('small'), 'chat'), WRITES[0][1], 'no');
    hosted.script = [{ content: 'Hi.' }];
    await turn(session(config(CLAUDE), 'chat'), 'Hello.');
    expect(hostedBodies).toHaveLength(1);
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  /** What lies in the scratch folders, which every chat may read. */
  const scratch = () => {
    try {
      const files = readdirSync(scratchRoot(), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
      return files.map((f) => readFileSync(join(f.parentPath, f.name), 'utf8'));
    } catch {
      return [];
    }
  };

  it('is no file of a long answer either, though one that holds none of it is saved as ever', async () => {
    const small = config('small');
    small.tools.maxOutputTokens = 200;
    const s = session(small);
    ollama.script = [look('mail'), { content: 'Noted.' }];
    const [mail] = ends(await turn(s, 'Have a look.'));
    expect(scratch()).toEqual([]);
    expect(mail.output).toContain('to see the rest');
    expect(mail.output).not.toContain(scratchRoot());
    expect(mail.summary).toBe(`${marker('mail')} · long output cut`);

    ollama.script = [look('files'), { content: 'Noted.' }];
    const [files] = ends(await turn(s, 'And at the files.'));
    expect(kindsFoundIn(scratch())).toEqual(['files']);
    expect(files.output).toContain(scratchRoot());
    expect(files.summary).toBe(`${marker('files')} · long output saved`);
  });

  it('is a file as ever of a long answer with only what the owner shares', async () => {
    const small = config('small', {}, { share: { calendar: true, mail: false, toolPictures: false } });
    small.tools.maxOutputTokens = 200;
    ollama.script = [look('calendar'), { content: 'Noted.' }];
    const [{ output }] = ends(await turn(session(small), 'Have a look.'));
    expect(kindsFoundIn(scratch())).toEqual(['calendar']);
    expect(output).toContain(scratchRoot());
  });
});

describe('a background command that a chat with mail started', () => {
  afterEach(() => killJobsIn(project));
  const ended = () => vi.waitFor(() => expect(runningJobs(project)).toEqual([]), 10_000);

  /** Such a chat starts one, with a word of the mail in its command line and in what it prints, and it ends. */
  async function started(): Promise<Job> {
    const s = await readHere('mail');
    const command = `echo ready; while [ ! -f go ]; do sleep 0.05; done; echo ${marker('mail')}`;
    ollama.script = [call('run_command', { command, background: true }), { content: 'Started.' }];
    await turn(s, 'Start it.');
    writeFileSync(join(project, 'go'), '');
    await ended();
    ollama.requests = [];
    return listJobs(project)[0];
  }

  it.each([
    ['a hosted chat', CLAUDE],
    ['one on this Mac', 'small'],
  ])('is told to %s in that folder by its number, and how it ended', async (_whose, model) => {
    const { id } = await started();
    const s = session(config(model));
    hosted.script = [{ content: 'Hi.' }];
    await turn(s, 'Hello.');
    const sent = [...hostedBodies, ...sentToOllama()];
    expect(sent[0]).toContain(`Background job #${id} exited with code 0.`);
    expect(kindsFoundIn(sent)).toEqual([]);
    expect(s.labels.label.holds).not.toHaveProperty('mail');
  });

  it('is in the list the jobs tool gives one on this Mac, which then holds mail', async () => {
    await started();
    const s = session(config('small'));
    ollama.script = [call('jobs', { action: 'list' }), { content: 'One ran.' }];
    const [list] = ends(await turn(s, 'What ran?'));
    expect(ollama.requests[0]).toBeDefined();
    expect(JSON.stringify(ollama.requests[0])).not.toContain(marker('mail'));
    expect(list.output).toContain(marker('mail'));
    expect(s.labels.label.holds).toHaveProperty('mail');
  });

  it('is left out of what the jobs tool shows a hosted chat, beside the others', async () => {
    const mail = await started();
    const other = startJob('echo tea', project, false);
    other.hasRead = QUAIL_SAID;
    await ended();
    const s = session(config(CLAUDE));
    const output = (job: Job) => call('jobs', { action: 'output', id: job.id });
    hosted.script = [call('jobs', { action: 'list' }), output(mail), output(other), { content: 'Tea.' }];
    const [list, kept, told] = ends(await turn(s, 'What ran?'));
    const leftOut = leftOutFor(['mail'], CLAUDE, 'the conversation that started it holds');
    expect(list.output).toMatch(new RegExp(`^#${mail.id} exited 0 · \\d+s · Left out: .*\\n#${other.id} .* echo tea$`));
    expect(list.output).toContain(leftOut);
    expect(kept).toMatchObject({ output: leftOut, summary: 'left out' });
    expect(told.output).toContain('tea');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
    expect(s.labels.label.holds).not.toHaveProperty('mail');

    // What it printed is still there for a chat that may have it.
    const here = session(config('small'));
    ollama.script = [output(mail), { content: 'It is done.' }];
    expect(ends(await turn(here, 'What did it say?'))[0].output).toContain(`${marker('mail')}\n[#`);
    expect(here.labels.label.holds).toHaveProperty('mail');
  });
});

describe('a to-do that holds mail', () => {
  const list = call('todos', { action: 'list' });
  beforeEach(() => {
    addTodo('Buy milk');
    addTodo(`Answer ${marker('mail')}`, undefined, JSON.stringify(holding('mail')));
  });

  it('is left out for a hosted model by itself, and the others are there', async () => {
    const s = session(config(CLAUDE), 'chat');
    hosted.script = [list, { content: 'Milk.' }];
    const [result] = ends(await turn(s, 'What is on my list?'));
    expect(result.output).toContain('Buy milk');
    expect(result.output).toContain(leftOutFor(['mail'], CLAUDE, '1 to-do holds'));
    expect(result.summary).toBe('2 open');
    expect(JSON.stringify(result.card)).toContain(marker('mail')); // the owner's own view of it
    expect(s.labels.label.holds).not.toHaveProperty('mail');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  it('is there for a model on this Mac that nobody has asked about, and the chat holds it', async () => {
    pulled = ['reads-todos'];
    const s = session(config('reads-todos'), 'chat');
    ollama.script = [list, { content: 'Milk, and a mail.' }];
    const [result] = ends(await turn(s, 'What is on my list?'));
    expect(result.output).toContain(marker('mail'));
    expect(result.output).not.toContain('Left out');
    expect(s.labels.label.holds).toHaveProperty('mail');
  });

  it('is left out by itself the first time too for one that an Ollama on this Mac passes on', async () => {
    noteServer(hosted.base, true); // as before it has said anything
    saysWhere = async () => Response.json({ models: [{ name: 'passed-on', remote_host: 'https://ollama.com' }] });
    const s = session(config('other/passed-on'), 'chat');
    hosted.script = [list, { content: 'Milk.' }];
    const [result] = ends(await turn(s, 'What is on my list?'));
    expect(result.output).toContain('Buy milk');
    expect(result.output).toContain(leftOutFor(['mail'], 'passed-on', '1 to-do holds'));
    expect(kindsFoundIn(hosted.requests.map((r) => JSON.stringify(r)))).toEqual([]);
  });
});

describe('a past conversation that held mail', () => {
  const search = call('memory', { action: 'search', text: 'picnic' });
  const past = (sessionId: string, summary: string, label: Label) =>
    storeEpisode({
      sessionId,
      title: 'Picnic',
      summary,
      topics: [],
      mode: 'chat',
      cwd: project,
      at: 1,
      label: JSON.stringify(label),
    });
  beforeEach(() => {
    addMemory('Likes a picnic.');
    past('aaaa1111', `The picnic, as ${marker('mail')} says.`, holding('mail'));
    past('bbbb2222', 'The picnic is by the lake.', OWNER_SAID);
  });

  it('is left out of a search by itself, and the rest is found', async () => {
    const s = session(config(CLAUDE), 'chat');
    hosted.script = [search, { content: 'By the lake.' }];
    const [{ output }] = ends(await turn(s, 'Where was that?'));
    expect(output).toContain('Likes a picnic.');
    expect(output).toContain('bbbb2222');
    expect(output).toContain(leftOutFor(['mail'], CLAUDE, '1 past conversation holds'));
    expect(s.labels.label.holds).not.toHaveProperty('mail');
    expect(kindsFoundIn(hostedBodies)).toEqual([]);
  });

  it('is found by a model on this Mac that nobody has asked about, whose chat then holds it', async () => {
    pulled = ['finds-talks'];
    const s = session(config('finds-talks'), 'chat');
    ollama.script = [search, { content: 'By the lake.' }];
    const [{ output }] = ends(await turn(s, 'Where was that?'));
    expect(output).toContain(marker('mail'));
    expect(output).not.toContain('Left out');
    expect(s.labels.label.holds).toHaveProperty('mail');
  });
});

describe('the bench, which can replay a conversation of the owner’s', () => {
  const fixture = (kind: DataKind): Fixture => ({
    version: 1,
    id: `session-${kind}`,
    source: 'session:1',
    mode: 'code',
    system: 'You are quail.',
    tools: [],
    messages: [
      { role: 'user', content: `${marker(kind)} `.repeat(30) },
      { role: 'assistant', content: 'ok' },
    ],
    label: JSON.stringify(holding(kind)),
    holdsMoney: false,
  });
  const replay = { model: CLAUDE, replayThinking: false };

  it('sends one that holds mail to no hosted model', async () => {
    const f = fixture('mail');
    await expect(replayFixture(ollama.host, f, replay)).rejects.toThrow(KeptBack);
    await expect(resumeProbe(ollama.host, f, replay)).rejects.toThrow(KeptBack);
    expect(hostedBodies).toEqual([]);
    hosted.script = [{ content: 'a' }, { content: 'b' }];
    await replayFixture(ollama.host, f, { ...replay, shared: ['mail'] });
    await replayFixture(ollama.host, fixture('files'), replay);
    expect(kindsFoundIn(hostedBodies)).toEqual(['mail', 'files']);
  });

  it('takes none that holds mail for its filler', () => {
    mkdirSync(userFixturesDir(), { recursive: true });
    for (const kind of ['mail', 'files'] as const) saveFixture(userFixturesDir(), fixture(kind));
    expect(kindsFoundIn([fillerCorpus(true).text.split('// src/')[0]])).toEqual(['files']);
  });
});

it('a label is saved so that all this holds after a restart', async () => {
  const s = await readHere('mail');
  expect(parseLabel(s.labels.toSave).holds).toHaveProperty('mail');
  expect(sharedKinds(s.config)).toEqual(['memory']);
});

describe('the facts the terminal offers to remember as it is left', { timeout: 30_000 }, () => {
  const FACT = `Answers ${marker('mail')} on Mondays.`;
  const EMBEDDER = 'hosted/embedder';

  /** Leaves a chat on this Mac that holds `kind`, and says yes to what is offered. `models` do the work for that. */
  async function leave(kind: DataKind, models: Partial<Config['models']>): Promise<void> {
    const facts = { content: JSON.stringify({ facts: [FACT] }) };
    ollama.responder = ({ format }) => (format ? facts : { content: 'Noted.' });
    hosted.script = [facts, { content: '{}' }];
    const a = await fullscreenApp(ollama, { columns: 100, rows: 30 });
    let hasLeft = false;
    void a.exited.then(() => void (hasLeft = true));
    try {
      a.session.config.memory.capture = 'ask';
      Object.assign(a.session.config.models, { embed: '', ...models });
      a.session.labels.note(holding(kind));
      const answers = () => a.session.conversation.view.messages.filter((m) => m.role === 'assistant').length;
      for (const n of [1, 2]) {
        await a.run(`I answer ${marker('mail')} on Mondays (${n}).`);
        await until(() => answers() === n && a.has('Message quail'), 'the answer');
      }
      hostedBodies = []; // a chat's own words are looked up with the embedder as they are typed
      await a.run('/exit');
      await until(() => hasLeft || a.has('Remember these'), 'the offer');
      await wait(LET_GO_MS + 200); // an Enter that comes at once would be the one that sent /exit
      if (!hasLeft) await a.press('\r');
      await a.exited;
    } finally {
      a.stop();
    }
  }

  it('are not looked for by a hosted model in a chat that holds mail, and are in another', async () => {
    await leave('mail', { fast: CLAUDE });
    expect(hostedBodies).toEqual([]);
    expect(allMemories()).toEqual([]);
    await leave('files', { fast: CLAUDE });
    expect(kindsFoundIn(hostedBodies)).toEqual(['mail']);
    expect(allMemories().map((m) => m.text)).toEqual([FACT]);
  });

  it.each<[DataKind, DataKind[]]>([
    ['mail', []],
    ['files', ['mail']],
  ])('of a chat that holds your %s are saved, and a hosted embedder is sent %j', async (kind, sent) => {
    await leave(kind, { embed: EMBEDDER });
    expect(allMemories().map((m) => m.text)).toEqual([FACT]);
    expect(kindsFoundIn(hostedBodies)).toEqual(sent);
  });
});
