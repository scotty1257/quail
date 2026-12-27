import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { startMcp, stopMcp } from '../src/mcp';
import type * as ProviderStart from '../src/models/providerstart';
import { dataDir } from '../src/paths';
import { closeDb } from '../src/store/db';
import { FakeOllama, held, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { realTempDir } from './helpers';

/*
 * The model that a message sent into a running turn goes to: the one that has the work, unless that one is elsewhere
 * and the conversation has read a secret by now, with this message or before it.
 */

/** The models whose servers were made ready, one for each time. */
const prepared: string[] = [];
/** Then, the models this quail had noted as in use, which a scheduled run leaves alone. */
const inUse: string[][] = [];
/** The same at the moment a turn moved to the heavy model. */
const atHandover: string[][] = [];
const running = (): string[] => {
  const path = join(dataDir(), 'models-in-use', `${process.pid}.json`);
  if (!existsSync(path)) return []; // only a provider's model so far, which takes no memory here
  const note = JSON.parse(readFileSync(path, 'utf8'));
  return note.models.flatMap((m: { model: string; running?: true }) => (m.running ? [m.model] : []));
};
vi.mock('../src/models/providerstart', async (original) => ({
  ...(await original<typeof ProviderStart>()),
  prepareModelServer: async function* (_config: Config, model: string) {
    prepared.push(model);
    inUse.push(running());
    yield* [];
  },
}));

const HOSTED = 'https://hosted.example';
const here = new FakeOllama();
const away = new FakeOpenAI('openai');
beforeAll(() => Promise.all([here.start(), away.start()]));
afterAll(async () => {
  setProviders(DEFAULT_PROVIDERS);
  away.close();
  await here.close();
});

let hub: SessionHub;
let root = '';
let going: ReturnType<typeof held>;
beforeEach(() => {
  const data = realTempDir('steer-model-data');
  for (const name of ['QUAIL_CONFIG_DIR', 'QUAIL_DATA_DIR']) vi.stubEnv(name, data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  closeDb();
  here.reset();
  away.reset();
  prepared.length = 0;
  inUse.length = 0;
  atHandover.length = 0;
  going = held();
  root = realTempDir('steer-model-root');
  writeFileSync(join(root, '.env'), `API_KEY=${SECRET}\n`);
  // The provider's address leads to the fake on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? away.base + url.slice(HOSTED.length) : input, init);
  });
});
afterEach(async () => {
  going.release();
  await hub.closeAll();
  stopMcp();
  closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const SECRET = 'sk-only-for-this-mac';
const call = (name: string, args: Record<string, unknown> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
const command = (name: string, text: string) => {
  const commands = join(process.env.QUAIL_CONFIG_DIR ?? '', 'commands');
  mkdirSync(commands, { recursive: true });
  writeFileSync(join(commands, `${name}.md`), text);
};

const keysSkill = () => {
  const skill = join(process.env.QUAIL_CONFIG_DIR ?? '', 'skills', 'keys');
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: keys\ndescription: Uses keys\n---\nUse the key with care.');
};

let asked = 0;
async function client(over: Partial<Config> = {}) {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: here.host,
    local: { ...DEFAULTS.local, start: false },
    providers: { ...DEFAULTS.providers, hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' } },
    grounding: 'off',
    checkpoints: false,
    memory: { capture: 'off', remote: '' },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    escalation: 'handover',
    escalateAfter: 1,
    models: { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: 'hosted/m1', embed: '' },
    ...over,
  };
  setProviders(config.providers);
  hub = new SessionHub({ config, roots: [root] });
  const frames: Frame[] = [];
  const conn = hub.attach({
    send: (f) => {
      frames.push(f);
      if (f.kind === 'event' && f.event?.type === 'escalated') atHandover.push(running());
    },
  });
  const request = async (method: string, params: Record<string, unknown>) => {
    const requestId = `r${++asked}`;
    await conn.handle({ kind: 'request', requestId, method, params } as never);
    const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
    if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
    return reply.result as Record<string, unknown>;
  };
  const { sessionId } = await request('session.open', { cwd: root, mode: 'code' });
  const ask = (method: string, params: Record<string, unknown> = {}) => request(method, { sessionId, ...params });
  await ask('session.setAuto', { auto: true });
  const events = () => frames.flatMap((f) => (f.kind === 'event' ? [f] : []));
  const queue = () => {
    const last = events().findLast((f) => f.controller?.kind === 'queue.updated')?.controller;
    return last?.kind === 'queue.updated' ? last.items : [];
  };
  return {
    ask,
    ended: () => events().filter((f) => f.controller?.kind === 'turn.ended').length,
    notices: () => events().flatMap((f) => (f.event?.type === 'notice' ? [f.event.text] : [])),
    /** Queues what was typed, a command or a message, and sends it into the running turn. */
    sendIn: async (line: string) => {
      if (line.startsWith('/')) await ask('command.invoke', { line });
      else await ask('turn.submit', { text: line, queue: true });
      await vi.waitFor(() => expect(queue()).toHaveLength(1), 5000);
      expect(await ask('queue.send', { index: 0, text: queue()[0] })).toMatchObject({ next: true });
    },
  };
}
type Client = Awaited<ReturnType<typeof client>>;

/** The models asked in the conversation's turns, in order. The title is asked for without tools. */
const turns: string[] = [];
/** Whether the secret was in a request that left this Mac. */
const leaked = () => JSON.stringify(away.requests).includes(SECRET);

/** The conversation's model fails its first step, so that the heavy one gets the turn; that makes `step` and waits. */
async function handedOver(step: Reply, over?: Partial<Config>): Promise<Client> {
  turns.length = 0;
  const answers = (model: string) =>
    turns.length === 1 ? { ...step, until: going.until } : { content: `By ${model}.` };
  here.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    const reply = turns.length ? answers(req.model) : call('read_file', { path: 'missing.txt' });
    turns.push(req.model);
    return reply;
  };
  away.responder = (req) => {
    const reply = answers('m1');
    turns.push(`hosted/${req.model}`);
    return reply;
  };
  const c = await client(over);
  await c.ask('turn.submit', { text: 'go' });
  await vi.waitFor(() => expect(turns).toHaveLength(2), 5000);
  return c;
}
/** Lets the step end, and with it the turn, and waits for `turn` turns to have ended. */
async function ends(c: Client, count = 2) {
  going.release();
  await vi.waitFor(() => expect(c.ended()).toBe(count), 10_000);
}
const NOT_SENT = "Didn't send this conversation to";
const refusals = (c: Client) => c.notices().filter((text) => text.startsWith(NOT_SENT));

describe('a message for the heavy model that has the work, at a provider', { timeout: 30_000 }, () => {
  it('goes to it as long as nothing secret was read, a skill as well', async () => {
    keysSkill();
    for (const line of ['use tabs', '/keys the one in @.env']) {
      going = held();
      prepared.length = 0;
      const c = await handedOver(call('list_files'));
      await c.sendIn(line);
      await ends(c);
      expect(turns).toEqual(['small', 'hosted/m1', 'hosted/m1']);
      expect(refusals(c)).toEqual([]);
      // The server of the model it runs on is made ready, and that of no other.
      expect(prepared).toEqual(['small', 'hosted/m1']);
      expect(leaked()).toBe(false);
      await hub.closeAll();
    }
  });

  it.each([
    ['that attaches a secret', 'use the key in @.env', 'had .env (an environment file) attached'],
    ['of a command whose file reads one', '/key', 'ran a command that reads .env (an environment file)'],
    ['of an MCP prompt that brings a file', '/fake:review x.ts', 'read file:///x.ts through MCP server fake'],
  ])('goes to the conversation’s own model %s, and the owner is told once', async (_what, line, read) => {
    command('key', 'Use this key: !`cat .env`');
    const fake = { command: process.execPath, args: [resolve('test/fixtures/fake-mcp.mjs')] };
    if (line.startsWith('/fake')) await startMcp({ ...DEFAULTS, mcp: { servers: { fake } } } as never, 5000);
    const c = await handedOver(call('list_files'));
    await c.sendIn(line);
    await ends(c);
    expect(turns).toEqual(['small', 'hosted/m1', 'small']);
    expect(refusals(c)).toHaveLength(1);
    expect(refusals(c)[0]).toContain(`${NOT_SENT} hosted/m1: it ${read}`);
    expect(refusals(c)[0]).toContain('hosted/m1 runs at hosted. Set [permissions] askNetworkAfterSecrets = false');
    expect(leaked()).toBe(false);
    expect(prepared).toEqual(['small', 'small']);
  });

  it.each(['and use it', '/keys use it'])(
    'goes to the conversation’s own model once the heavy one has read a secret itself: %s',
    async (line) => {
      keysSkill();
      const c = await handedOver(call('read_file', { path: '.env' }));
      await c.sendIn(line);
      await ends(c);
      expect(turns).toEqual(['small', 'hosted/m1', 'small']);
      expect(refusals(c)).toHaveLength(1);
      expect(away.requests).toHaveLength(1);
    },
  );

  it('is not refused a second time in its turn, when that gets stuck too', async () => {
    const c = await handedOver(call('list_files'));
    const { responder } = here;
    here.responder = (req) => {
      const reply = responder?.(req);
      return turns.length === 3 && req.tools?.length ? call('read_file', { path: 'missing.txt' }) : reply;
    };
    await c.sendIn('use the key in @.env');
    await ends(c);
    expect(turns).toEqual(['small', 'hosted/m1', 'small', 'small']);
    expect(refusals(c)).toHaveLength(1);
  });

  it('goes to it all the same when the owner has turned the guard off', async () => {
    const permissions = { ...DEFAULTS.permissions, askNetworkAfterSecrets: false };
    const c = await handedOver(call('list_files'), { permissions });
    await c.sendIn('use the key in @.env');
    await ends(c);
    expect(turns).toEqual(['small', 'hosted/m1', 'hosted/m1']);
    expect(refusals(c)).toEqual([]);
  });

  it('goes to one that Ollama runs on this machine, and not to one in its cloud', async () => {
    const models = { ...DEFAULTS.models, code: 'small', fast: 'small', heavy: 'big', embed: '' };
    for (const [cloud, goesTo] of [
      [[], 'big'],
      [['big'], 'small'],
    ] as const) {
      going = held();
      inUse.length = 0;
      here.cloud = [...cloud];
      const c = await handedOver(call('list_files'), { models });
      await c.sendIn('use the key in @.env');
      await ends(c);
      expect(turns).toEqual(['small', 'big', goesTo]);
      expect(atHandover.at(-1)).toEqual(cloud.length ? [] : ['big']);
      // The one that was chosen is noted before its server is made ready, so no scheduled run takes its place meanwhile.
      expect(inUse).toEqual([['small'], [goesTo]]);
      expect(refusals(c)).toHaveLength(goesTo === 'big' ? 0 : 1);
      await hub.closeAll();
    }
  });

  it('makes the first model ready again when the heavy one can’t answer', async () => {
    const c = await handedOver(call('list_files'));
    const { responder } = away;
    away.responder = (req) => ({ ...responder?.(req), ...(turns.length === 3 ? { content: '' } : {}) });
    await c.sendIn('use tabs');
    await ends(c);
    expect(turns).toEqual(['small', 'hosted/m1', 'hosted/m1', 'small']);
    expect(prepared).toEqual(['small', 'hosted/m1', 'small']);
    expect(inUse).toEqual([['small'], [], ['small']]);
  });
});

describe('a message for the model that a command named, at a provider', { timeout: 30_000 }, () => {
  /** /fix runs on the hosted model, and its first step waits. */
  async function fixing(step: Reply): Promise<Client> {
    command('fix', '---\nmodel: hosted/m1\nthink: true\n---\nFix it.');
    turns.length = 0;
    away.responder = (req) => {
      turns.push(`hosted/${req.model}`);
      return turns.length === 1 ? { ...step, until: going.until } : { content: 'By m1.' };
    };
    here.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      turns.push(req.model);
      return { content: 'By small.' };
    };
    const c = await client();
    await c.ask('command.invoke', { line: '/fix' });
    await vi.waitFor(() => expect(turns).toHaveLength(1), 5000);
    return c;
  }
  const kept = (c: Client) => c.notices().filter((text) => text.includes('runs on small, not on hosted/m1'));

  it('goes to it as long as nothing secret was read', async () => {
    const c = await fixing(call('list_files'));
    await c.sendIn('use tabs');
    await ends(c);
    expect(turns).toEqual(['hosted/m1', 'hosted/m1']);
    expect(kept(c)).toEqual([]);
  });

  it.each([
    ['when it attaches a secret', call('list_files'), 'use the key in @.env'],
    ['when that model has read one itself', call('read_file', { path: '.env' }), 'and use it'],
  ])('goes to the conversation’s own model %s', async (_when, step, line) => {
    const c = await fixing(step);
    await c.sendIn(line);
    await ends(c);
    expect(turns).toEqual(['hosted/m1', 'small']);
    expect(kept(c)).toHaveLength(1);
    expect(kept(c)[0]).toMatch(/^This message runs on small, not on hosted\/m1: this conversation (had|read) /);
    expect(leaked()).toBe(false);
    expect(prepared).toEqual(['hosted/m1', 'small']);
    // Its message is not taken for one that was sent there.
    const again = await c.ask('session.revise', { action: 'retry' }).catch((e: Error) => e.message);
    expect(again).toMatchObject({ action: 'retry' });
    await vi.waitFor(() => expect(turns).toEqual(['hosted/m1', 'small', 'small']), 10_000);
  });

  it('stays off that model for a second message, and says why only once', async () => {
    const c = await fixing(call('list_files'));
    const goingOn = held();
    here.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      turns.push(req.model);
      return turns.length === 2 ? { ...call('list_files'), until: goingOn.until } : { content: 'By small.' };
    };
    await c.sendIn('use the key in @.env');
    going.release();
    await vi.waitFor(() => expect(turns).toEqual(['hosted/m1', 'small']), 10_000);
    await c.sendIn('and use tabs');
    goingOn.release();
    await ends(c, 3);
    expect(turns).toEqual(['hosted/m1', 'small', 'small']);
    expect(kept(c)).toHaveLength(1);
    expect(leaked()).toBe(false);
  });
});
