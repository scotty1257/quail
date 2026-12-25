import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { savedConversation } from '../src/interaction/lifecycle';
import { modelSeesImages } from '../src/llm/client';
import { DEFAULT_PROVIDERS, isHosted, runsHere, serverOf, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { defineTool } from '../src/tools/registry';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * Models that see images and are reached like local ones, but run elsewhere: Ollama's cloud models behind the local
 * Ollama, and a llama-server at another address (#545). A tool's pictures (a screenshot) go to neither.
 */
const FAR = 'http://gpu-box.test:8080';
const CLOUD = 'qwen3-vl:235b-cloud';
/** A cloud model under a name of the owner's own (`ollama cp`). */
const ALIAS = 'eyes';
const ollama = new FakeOllama();
const near = new FakeOpenAI('llama');
const far = new FakeOpenAI('llama');
const SHOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const MINE = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TURNS = { timeout: 30_000 };
let cwd = '';

beforeAll(async () => {
  await ollama.start();
  await near.start();
  await far.start();
});
afterAll(async () => {
  ollama.close();
  await near.close();
  await far.close();
});
beforeEach(() => {
  ollama.reset();
  ollama.capabilities = ['completion', 'tools', 'vision'];
  ollama.cloud = [CLOUD, ALIAS];
  near.reset();
  far.reset();
  near.vision = true;
  far.vision = true;
  store.closeDb();
  store.getDb(join(mkdtempSync(join(tmpdir(), 'quail-elsewhere-db-')), 'quail.db'));
  cwd = mkdtempSync(join(tmpdir(), 'quail-elsewhere-'));
  // The far server's address goes to a fake on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return url.startsWith(FAR) ? real(far.base + url.slice(FAR.length), init) : real(input, init);
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
});

/** Stands in for the screenshot tool: like it, it asks whether the model may have a picture. It captures nothing. */
const camera = defineTool({
  name: 'camera',
  description: 'Takes a picture of the screen.',
  schema: z.object({}),
  risk: 'safe',
  label: () => '',
  run: async (_args, ctx) =>
    (await ctx.canSeeImages?.())
      ? { output: 'The window.', summary: 'took 1', images: [SHOT] }
      : { output: "This model can't see images.", summary: 'no vision', isError: true },
});

function session(model: string, saved: Partial<Parameters<typeof createSession>[0]> = {}, heavy = model): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    escalation: 'handover',
    escalateAfter: 2,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: model, code: model, fast: model, heavy },
  };
  config.providers = {
    ...config.providers,
    near: { kind: 'llama-server', baseUrl: `${near.base}/v1` },
    far: { kind: 'llama-server', baseUrl: `${FAR}/v1` },
    same: { baseUrl: `${ollama.host}/v1` },
  };
  setProviders(config.providers);
  const s = createSession({ config, mode: 'chat', cwd, model, skills: false, ...saved });
  s.tools.push(camera);
  return s;
}

/** Runs a turn and gives what the owner was told. */
async function say(s: Session, input: string, images?: string[]): Promise<string[]> {
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const, images };
  for await (const ev of s.run(input, opts)) events.push(ev);
  return events.flatMap((ev) => (ev.type === 'notice' ? [ev.text] : []));
}

const call = (name: string, args = {}) => ({ tool_calls: [{ function: { name, arguments: args } }] });
const serverFor = (model: string) => (model === 'far/seer' ? far : model === 'near/seer' ? near : ollama);
const sent = (model: string) =>
  serverFor(model).requests.flatMap((r) => {
    const { model: asked, messages } = r as { model: string; messages: unknown };
    return serverFor(model) !== ollama || asked === model ? [JSON.stringify(messages)] : [];
  });

/** A conversation on `model` with a picture the owner sent and one a tool took. */
async function photographed(model: string): Promise<Session> {
  const s = session(model);
  serverFor(model).script = [call('camera'), { content: 'A window.' }];
  await say(s, 'What is on my screen? Mine is attached.', [MINE]);
  return s;
}

const ELSEWHERE = [CLOUD, ALIAS, 'far/seer'];

describe('a model that sees images and runs elsewhere', TURNS, () => {
  it.each(ELSEWHERE)('%s gets no new screenshot, and does get the owner’s picture', async (model) => {
    await photographed(model);
    expect(sent(model)).toHaveLength(2);
    for (const request of sent(model)) expect(request).not.toContain(SHOT);
    expect(sent(model)[1]).toContain(MINE);
    expect(sent(model)[1]).toContain("can't see images");
  });

  it.each(ELSEWHERE.flatMap((model) => ['small', 'near/seer'].map((from) => [model, from] as const)))(
    '%s gets no screenshot saved under %s, the owner is told once, and the bytes stay',
    async (model, from) => {
      const { id } = await photographed(from);
      expect(sent(from).at(-1)).toContain(SHOT);
      const s = session(model, { ...savedConversation(store.loadSession(id)), model });
      serverFor(model).script = [{ content: 'Four.' }, { content: 'Six.' }];
      const told = await say(s, '2+2?');
      expect(told).toHaveLength(1);
      expect(told[0]).toContain('the pictures that tools took in this conversation, such as screenshots, are not sent');
      expect(told[0]).toContain(
        model === 'far/seer' ? "quail can't tell that far/seer runs on this computer" : 'is a hosted model',
      );
      expect(await say(s, '3+3?')).toEqual([]);
      const [first, second] = sent(model);
      expect(first).not.toContain(SHOT);
      expect(first).toContain(MINE);
      expect(second.startsWith(first.slice(0, -1))).toBe(true);
      // Back on a model here, it is there again.
      s.model = from;
      serverFor(from).script = [{ content: 'A window.' }];
      expect(await say(s, 'And the window?')).toEqual([]);
      expect(sent(from).at(-1)).toContain(SHOT);
    },
  );

  it('a local model that sees gets a screenshot another local one was given', async () => {
    const s = await photographed('near/seer');
    s.model = 'small';
    expect(await say(s, '2+2?')).toEqual([]);
    expect(sent('small').at(-1)).toContain(SHOT);
  });

  it('is told apart from one on this Mac', async () => {
    session('small');
    const sees = (model: string) => modelSeesImages(ollama.host, model);
    expect(await Promise.all(['small', 'near/seer'].map(sees))).toEqual([true, true]);
    expect(await Promise.all(ELSEWHERE.map(sees))).toEqual([false, false, false]);
    expect([CLOUD, ALIAS, 'gpt-oss:cloud'].map(isHosted)).toEqual([true, true, true]);
    // A provider's model has the provider to go by, and a name alone is not a tag.
    expect(['small', 'near/x:cloud', 'my-cloud'].map(isHosted)).toEqual([false, false, false]);
    // Ollama's OpenAI-style address, set up as a provider, reaches the same cloud.
    for (const model of [`same/${CLOUD}`, `same/${ALIAS}`]) {
      expect(isHosted(model)).toBe(true);
      expect(runsHere(ollama.host, model)).toBe(false);
      expect(serverOf(ollama.host, model)).toBe('https://ollama.com');
    }
    expect(runsHere(ollama.host, 'same/small')).toBe(true);
    expect(serverOf(ollama.host, CLOUD)).toBe('https://ollama.com');
    expect(serverOf(ollama.host, ALIAS)).toBe('https://ollama.com');
    expect(serverOf(ollama.host, 'small')).toBe(ollama.host);
    // An Ollama that hasn't said where the model runs: it counts as elsewhere.
    expect(serverOf(ollama.host, 'never-asked')).toBeUndefined();
  });

  it('an Ollama on another computer gets none either', async () => {
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      real(String(input instanceof Request ? input.url : input).replace('http://studio.test:11434', ollama.host), init),
    );
    expect(await modelSeesImages('http://studio.test:11434', 'small')).toBe(false);
  });

  it('a cloud conversation never escalates to a model on this Mac', () => {
    expect(session(CLOUD).mayEscalateTo('big')).toBe(false);
    expect(session('small').mayEscalateTo(CLOUD)).toBe(true);
  });
});

describe('a conversation that read a secret', TURNS, () => {
  const STUDIO = 'http://studio.test:11434';
  const failing = [call('read_file', { path: 'missing1.txt' }), call('read_file', { path: 'missing2.txt' })];

  /** A turn on `model` that fails twice, which asks for the heavy model, after the conversation read a secret. */
  async function stuck(model: string, heavy: string, escalation: Config['escalation'], host = ollama.host) {
    const s = session(model, { egress: 'read a secret (~/.ssh/id_ed25519)' }, heavy);
    s.config.escalation = escalation;
    s.config.host = host;
    serverFor(model).script = [...failing, { content: 'Done.' }];
    return say(s, 'Look around.');
  }

  /** An Ollama at another address, which is the fake on this machine. */
  function ollamaElsewhere() {
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
      real(String(input instanceof Request ? input.url : input).replace(STUDIO, ollama.host), init),
    );
  }

  const refusal = (heavy: string, place: string) =>
    `Didn't send this conversation to ${heavy}: it read a secret (~/.ssh/id_ed25519), and ${heavy} runs ${place}. Set [permissions] askNetworkAfterSecrets = false to allow it, or /clear to start fresh.`;

  it.each(
    (['handover', 'consult'] as const).flatMap((how) => [
      [how, CLOUD, "in Ollama's cloud"] as const,
      [how, ALIAS, "in Ollama's cloud"] as const,
      [how, 'far/seer', 'at far'] as const,
    ]),
  )('a %s to %s is refused, and nothing is sent to it', async (how, heavy, place) => {
    expect(await stuck('near/seer', heavy, how)).toContain(refusal(heavy, place));
    expect(sent(heavy)).toEqual([]);
    expect(sent('near/seer')).toHaveLength(3);
  });

  it.each(['handover', 'consult'] as const)('nor a %s to one named by a provider at Ollama’s address', async (how) => {
    const heavy = `same/${CLOUD}`;
    expect(await stuck('near/seer', heavy, how)).toContain(refusal(heavy, "in Ollama's cloud"));
  });

  it('nor to an Ollama on another computer', async () => {
    ollamaElsewhere();
    expect(await stuck('near/seer', 'big', 'handover', STUDIO)).toContain(refusal('big', `at ${STUDIO}`));
    expect(sent('big')).toEqual([]);
  });

  it('a model on this Mac still gets it', async () => {
    const told = await stuck('near/seer', 'big', 'handover');
    expect(told.join()).not.toContain("Didn't send");
    expect(sent('big')).toHaveLength(1);
  });

  it('so does one where the conversation went already', async () => {
    const told = await stuck(CLOUD, ALIAS, 'handover');
    expect(told.join()).not.toContain("Didn't send");
    expect(sent(ALIAS)).toHaveLength(1);
  });
});

describe('the models Ollama has loaded', TURNS, () => {
  /** What is unloaded when a turn on `small` gets stuck and asks `heavy`, with `small` and an embedder loaded. */
  async function unloadedFor(heavy: string, escalation: Config['escalation']) {
    const s = session('small', {}, heavy);
    s.config.escalation = escalation;
    ollama.ps = ['small', 'embedder'];
    const missing = (n: number) => call('read_file', { path: `missing${n}.txt` });
    ollama.script = [missing(1), missing(2), { content: 'Look elsewhere.' }, { content: 'Done.' }];
    await say(s, 'Look around.');
    expect(sent(heavy).length).toBeGreaterThan(0);
    return [...new Set(ollama.unloaded)].sort();
  }

  it.each((['handover', 'consult'] as const).flatMap((how) => [CLOUD, ALIAS].map((heavy) => [how, heavy] as const)))(
    'stay loaded for a %s to %s, which needs no memory here',
    async (how, heavy) => {
      expect(await unloadedFor(heavy, how)).toEqual([]);
    },
  );

  it('stay loaded when a cloud model fails and the turn goes back', async () => {
    const s = session('small', {}, CLOUD);
    ollama.ps = ['small', 'embedder'];
    ollama.responder = (r) =>
      r.model === CLOUD
        ? { error: { status: 401, message: 'no access' } }
        : (ollama.script.shift() ?? { content: 'Done.' });
    ollama.script = [call('read_file', { path: 'a.txt' }), call('read_file', { path: 'b.txt' })];
    expect((await say(s, 'Look around.')).join()).toContain('small carries on with the turn');
    expect(ollama.unloaded).toEqual([]);
  });

  it.each(['handover', 'consult'] as const)('make room for a %s to a model here', async (how) => {
    expect(await unloadedFor('big', how)).toContain('small');
  });
});
