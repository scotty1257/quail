import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { pinForTurn, readyOn, type TurnPins } from '../src/interaction/turnpins';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { closeDb, loadSessionById } from '../src/store/db';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * A turn on another model than its conversation's: a custom command's (`model:` in its file) or the heavy model's
 * (#500). The conversation stays on its own model, whatever the turn runs on.
 */

const HOSTED = 'https://hosted.example';
const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');

beforeAll(async () => {
  await ollama.start();
  await hosted.start();
});
afterAll(async () => {
  await ollama.close();
  await hosted.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  const data = mkdtempSync(join(tmpdir(), 'quail-command-model-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  ollama.reset();
  hosted.script = [];
  hosted.requests = [];
  const provider = { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' };
  setProviders({ ...DEFAULT_PROVIDERS, hosted: provider, elsewhere: provider });
  // The hosted providers' address goes to the fake server on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? hosted.base + url.slice(HOSTED.length) : input, init);
  });
});
afterEach(() => {
  closeDb();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function session(model = 'small', over: Partial<Config> = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, code: model, chat: model, fast: model, heavy: model },
    ...over,
  };
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), 'quail-command-model-cwd-')));
  return createSession({ config, mode: 'code', cwd, model });
}

/** Runs one turn on what `pins` names, as both front ends do for a custom command, and returns what it told. */
async function turn(s: Session, text: string, pins: TurnPins = {}): Promise<AgentEvent[]> {
  if (pins.model) await s.learnWhereModelsRun();
  const { unpin } = pinForTurn(s, pins);
  const events: AgentEvent[] = [];
  const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const };
  try {
    for await (const event of s.run(text, opts)) events.push(event);
  } finally {
    unpin();
  }
  return events;
}

const notices = (events: AgentEvent[]) => events.flatMap((e) => (e.type === 'notice' ? [e] : []));
/** The system prompt of the `n`th request to the local model. */
const systemSent = (n: number) => ollama.requests[n].messages[0].content;

describe("the conversation's own model while a turn runs on another (#500)", () => {
  it('is what the saved copy names all through a command’s turn, so a crash leaves the conversation on it', async () => {
    const s = session();
    const saved: (string | undefined)[] = [];
    ollama.responder = (request) => {
      saved.push(request.model, loadSessionById(s.id)?.model);
      return { content: 'A recipe.' };
    };
    await turn(s, 'Write a recipe', { model: 'big' });
    expect(saved).toEqual(['big', 'small']);
    expect(s.model).toBe('small');
    expect(loadSessionById(s.id)?.model).toBe('small');
  });

  it('is what the saved copy names while the heavy model has the turn', async () => {
    const s = session('small', { escalation: 'handover', escalateAfter: 2 });
    s.config.models.heavy = 'big';
    const saved: Record<string, string | undefined> = {};
    const missing = (path: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path } } }],
    });
    let asked = 0;
    ollama.responder = (request) => {
      asked += 1;
      saved[`${asked} ${request.model}`] = loadSessionById(s.id)?.model;
      return asked < 5 ? missing(`missing${asked}.txt`) : { content: 'done' };
    };
    await turn(s, 'look around');
    expect(saved).toEqual({
      '1 small': 'small',
      '2 small': 'small',
      '3 big': 'small',
      '4 big': 'small',
      '5 big': 'small',
    });
    expect(s.model).toBe('small');
  });

  it('chooses the style of the prompt, also when a command’s turn is the first', async () => {
    const own = session();
    await turn(own, 'hello');
    const s = session();
    hosted.script = [{ content: 'A plan.' }];
    await turn(s, 'Plan it', { model: 'hosted/m1' });
    await turn(s, 'thanks');
    expect(hosted.requests).toHaveLength(1);
    expect(systemSent(1)).toBe(systemSent(0));
    expect(hosted.requests[0].messages).toMatchObject([{ role: 'system', content: systemSent(0) }, { role: 'user' }]);
  });
});

describe('the thinking of a command that names only a model (#500)', () => {
  it('is the level that model starts at, not the conversation’s', async () => {
    const s = session();
    s.think = false;
    s.config.thinking.models = { 'gpt-oss:20b': 'medium' };
    await turn(s, 'Plan it', { model: 'gpt-oss:20b' });
    await turn(s, 'thanks');
    expect(ollama.requests.map((r) => [r.model, r.think])).toEqual([
      ['gpt-oss:20b', 'medium'],
      ['small', false],
    ]);
  });
});

describe('a command that sends the conversation to a provider (#500)', () => {
  const TOLD =
    'This command runs on hosted/m1, so your conversation is sent to hosted. Take `model:` out of its file to keep it on small.';
  beforeEach(() => {
    hosted.script = [{ content: 'One.' }, { content: 'Two.' }, { content: 'Three.' }];
  });

  it('says so and names the provider before anything is sent, the first time in a conversation', async () => {
    const s = session();
    const { unpin } = pinForTurn(s, { model: 'hosted/m1' });
    const opts = { signal: new AbortController().signal, approve: async () => 'yes' as const };
    let sentBefore: number | undefined;
    for await (const event of s.run('Plan it', opts))
      if (event.type === 'notice' && event.text === TOLD) sentBefore = hosted.requests.length;
    unpin();
    expect(sentBefore).toBe(0);
    expect(notices(await turn(s, 'Plan more', { model: 'hosted/m1' }))).toEqual([]);
    s.clear();
    expect(notices(await turn(s, 'Plan it', { model: 'hosted/m1' }))).toMatchObject([{ text: TOLD, tone: 'info' }]);
  });

  it('says it once also when the conversation was reopened in between', async () => {
    const s = session();
    expect(notices(await turn(s, 'Plan it', { model: 'hosted/m1' }))).toHaveLength(1);
    const { messages } = loadSessionById(s.id)!;
    const again = createSession({ config: s.config, mode: 'code', cwd: s.cwd, model: 'small', messages });
    expect(notices(await turn(again, 'Plan more', { model: 'hosted/m1' }))).toEqual([]);
  });

  it('says it for another provider than the conversation’s own, and not for the same one', async () => {
    const s = session('hosted/m1');
    expect(notices(await turn(s, 'Plan it', { model: 'hosted/m2' }))).toEqual([]);
    const [told] = notices(await turn(s, 'Plan it', { model: 'elsewhere/m1' }));
    expect(told.text).toContain('is sent to elsewhere. Take `model:` out of its file to keep it on hosted/m1.');
  });

  it('says nothing for a model on this machine, or for a turn on the conversation’s own', async () => {
    const s = session();
    expect(notices(await turn(s, 'Plan it', { model: 'big' }))).toEqual([]);
    expect(notices(await turn(session('hosted/m1'), 'hello'))).toEqual([]);
  });
});

describe('a command that names a hosted model once the conversation has read a secret (#500)', () => {
  const READ = 'read a secret (~/.ssh/id_ed25519)';
  const kept = (model: string) =>
    `This command runs on small, not on ${model}: this conversation ${READ}, and ${model} runs at hosted. Set [permissions] askNetworkAfterSecrets = false to allow it, or /clear to start fresh.`;
  /** A conversation that has read a secret, with `planner` as another name for a hosted model. */
  function tainted(model = 'small', over: Partial<Config> = {}) {
    const s = session(model, { aliases: { planner: 'hosted/m1' }, ...over });
    s.egress.note(READ);
    hosted.script = [{ content: 'A plan.' }];
    return s;
  }

  it.each(['hosted/m1', 'planner'])('runs on the conversation’s own model instead of %s', async (model) => {
    const s = tainted();
    s.think = false;
    const { unpin, kept: said } = pinForTurn(s, { model, think: true });
    expect([s.model, s.think, s.pins]).toEqual(['small', 'high', { think: true }]);
    expect(said).toBe(kept(model));
    unpin();
    expect([s.model, s.think, s.pins]).toEqual(['small', false, undefined]);
    await turn(s, 'Plan it', { model });
    expect(hosted.requests).toEqual([]);
    expect(ollama.requests.map((r) => r.model)).toEqual(['small']);
    // Its pictures go to that model too, so that is the one they are checked against.
    expect(readyOn(s, { model }).model).toBe('small');
  });

  it('stays on the conversation’s model after an ordinary read outside the project too', async () => {
    const s = session('small');
    const outside = 'read ~/notes.txt (a file outside the project)';
    s.egress.note({ outside });
    await s.learnWhereModelsRun();
    expect(s.egress.taint).toBeUndefined();
    expect(s.sendsOutTo('hosted/m1')).toMatchObject({ taint: outside });
    const { unpin, kept: said } = pinForTurn(s, { model: 'hosted/m1' });
    unpin();
    expect(said).toContain(`this conversation ${outside}, and hosted/m1 runs at hosted.`);
  });

  it('stays on the conversation’s model after a page where the owner may be signed in too', () => {
    const s = session('small');
    s.egress.readPage('shop.test');
    const taint = 'read a page of shop.test, where the browser may be signed in';
    expect(s.sendsOutTo('hosted/m1')).toMatchObject({ taint });
    const { unpin, kept: said } = pinForTurn(s, { model: 'hosted/m1' });
    unpin();
    expect(said).toContain(`this conversation ${taint}, and hosted/m1 runs at hosted.`);
  });

  it('names the file it read on one line', () => {
    const s = session('small');
    s.egress.note('read a secret (~/.ssh/one\ntwo)');
    const { unpin, kept: said } = pinForTurn(s, { model: 'hosted/m1' });
    unpin();
    expect(said).toContain('this conversation read a secret (~/.ssh/one\\ntwo), and hosted/m1 runs at hosted.');
  });

  it('its message is held to the rules that the session just brought back', () => {
    const older = { rules: 'older' };
    const back = { rules: 'back' };
    const s = {
      settings: older,
      retrySettings() {
        this.settings = back;
      },
      sendsOutTo: () => undefined,
    };
    const ready = readyOn(s as never, { model: 'big' });
    ready.retrySettings();
    expect(ready.settings).toBe(back);
  });

  it('runs on it at the provider the conversation uses already, or when the owner allows it', async () => {
    const same = tainted('hosted/m2');
    const allowed = tainted('small', { permissions: { ...DEFAULTS.permissions, askNetworkAfterSecrets: false } });
    for (const s of [same, allowed]) {
      hosted.requests = [];
      hosted.script = [{ content: 'A plan.' }];
      expect(readyOn(s, { model: 'hosted/m1' }).model).toBe('hosted/m1');
      await turn(s, 'Plan it', { model: 'hosted/m1' });
      expect(hosted.requests.map((r) => r.model)).toEqual(['m1']);
    }
  });

  it.each(['hosted/m1', 'planner'])(
    'keeps a subagent whose model is %s on the conversation’s own too',
    async (agent) => {
      const names = { code: 'small', chat: 'small', fast: 'small', heavy: 'small', agent };
      const s = tainted('small', { models: { ...DEFAULTS.models, ...names } });
      const task = { function: { name: 'task', arguments: { task: 'Check KEY=abc', agent: 'explore' } } };
      ollama.script = [
        { tool_calls: [task, { function: { ...task.function, arguments: { task: 'And LOG', agent: 'explore' } } }] },
      ];
      const said = notices(await turn(s, 'Have it checked')).map((n) => n.text);
      // Said to the owner, once a turn however many of them run.
      expect(said.filter((text) => text.startsWith('The explore agent runs on small, not on'))).toEqual([
        `The explore agent runs on small, not on ${agent}: this conversation ${READ}, and ${agent} runs at hosted. Set [permissions] askNetworkAfterSecrets = false to allow it, or /clear to start fresh.`,
      ]);
      expect(hosted.requests).toEqual([]);
      expect(ollama.requests.length).toBeGreaterThan(2);
    },
  );

  it('says so as the subagent starts, also when it is stopped', async () => {
    const names = { code: 'small', chat: 'small', fast: 'small', heavy: 'small', agent: 'hosted/m1' };
    const s = tainted('small', { models: { ...DEFAULTS.models, ...names } });
    const task = { function: { name: 'task', arguments: { task: 'Check it', agent: 'explore' } } };
    const stop = new AbortController();
    const said: string[] = [];
    ollama.responder = () => {
      if (ollama.requests.length === 1) return { tool_calls: [task] };
      setTimeout(() => stop.abort(), 100);
      return { content: 'Looking. '.repeat(50), delayMs: 20 };
    };
    try {
      for await (const e of s.run('Have it checked', { signal: stop.signal, approve: async () => 'yes' as const }))
        if (e.type === 'notice') said.push(e.text);
    } catch {} // a stopped request may throw
    expect(said).toContainEqual(expect.stringMatching(/^The explore agent runs on small, not on hosted\/m1: /));
  });

  it('stays on its own model instead of one in Ollama’s cloud, a subagent too', async () => {
    const cloud = 'gpt-oss:120b-cloud';
    const names = { code: 'small', chat: 'small', fast: 'small', heavy: 'small', agent: cloud };
    const s = tainted('small', { models: { ...DEFAULTS.models, ...names } });
    const task = { function: { name: 'task', arguments: { task: 'Check', agent: 'explore' } } };
    ollama.script = [{ tool_calls: [task] }];
    const said = notices(await turn(s, 'Have it checked', { model: cloud })).map((n) => n.text);
    expect(said.join()).toContain(`${cloud} runs in Ollama's cloud`);
    expect(new Set(ollama.requests.map((r) => r.model))).toEqual(new Set(['small']));
  });

  it('a subagent on a local model Ollama was not asked about yet still runs on it', async () => {
    const names = { code: 'small', chat: 'small', fast: 'small', heavy: 'small', agent: 'big' };
    const s = tainted('small', { models: { ...DEFAULTS.models, ...names } });
    const task = { function: { name: 'task', arguments: { task: 'Check', agent: 'explore' } } };
    ollama.script = [{ tool_calls: [task] }];
    const said = notices(await turn(s, 'Have it checked')).map((n) => n.text);
    expect(said.join()).not.toContain('The explore agent runs on');
    expect(ollama.requests.map((r) => r.model)).toContain('big');
  });

  it.each([
    ['takes too long to answer', (s: Session) => (s.whereLimitMs = 30) && undefined],
    ['is stopped by the owner', () => AbortSignal.timeout(30)],
  ])(
    'the wait for where Ollama’s models run ends when it %s, and they count as elsewhere',
    async (_when, how) => {
      ollama.listing = new Promise(() => {}); // never answers
      const s = tainted();
      await s.learnWhereModelsRun(how(s));
      expect(s.sendsOutTo('never-listed')).toMatchObject({ taint: READ });
    },
    2000,
  );

  it('the conversation’s own model is never refused, also when Ollama can’t be reached or doesn’t list it', async () => {
    const own = 'unlisted';
    const names = { code: own, chat: own, fast: own, heavy: own, agent: own };
    const s = tainted(own, { models: { ...DEFAULTS.models, ...names }, aliases: { mine: own } });
    const task = { function: { name: 'task', arguments: { task: 'Check', agent: 'explore' } } };
    ollama.script = [{ tool_calls: [task] }];
    const said = notices(await turn(s, 'Have it checked')).map((n) => n.text);
    expect(said.join()).not.toContain('The explore agent runs on');
    s.config.host = 'http://127.0.0.1:9'; // nothing answers there
    await s.learnWhereModelsRun();
    expect([own, 'mine'].map((model) => s.sendsOutTo(model))).toEqual([undefined, undefined]);
    expect(s.sendsOutTo('another-unlisted')).toBeDefined();
  });

  it.each([
    ['at a provider', 'hosted/m1'],
    ['in Ollama’s cloud', 'gpt-oss:120b-cloud'],
    ['Ollama says nothing of', 'never-listed'],
  ])('stays on its own model when the message itself brings the secret and names one %s', async (_where, model) => {
    const s = session('small');
    s.think = false;
    const { unpin } = pinForTurn(s, { model, think: true });
    expect([s.model, s.ownModel]).toEqual([model, 'small']);
    const input = 'Use the key.\n\n<attached_files>\n<file path=".env">\nKEY=1\n</file>\n</attached_files>';
    const seen = { signal: new AbortController().signal, approve: async () => 'yes' as const, images: ['aGk='] };
    const events: AgentEvent[] = [];
    for await (const e of s.run(input, seen)) {
      events.push(e);
      if (e.type === 'text') expect([s.model, s.think, s.pins]).toEqual(['small', 'high', { think: true }]);
    }
    expect(ollama.requests.map((r) => r.model)).toEqual(['small']);
    expect(hosted.requests).toEqual([]);
    const said = notices(events).map((n) => n.text);
    expect(said.filter((text) => text.startsWith(`This command runs on small, not on ${model}`))).toHaveLength(1);
    // Its picture was checked for the other model, and this one can't see it.
    expect(JSON.stringify(ollama.requests)).not.toContain('aGk=');
    unpin();
    expect([s.model, s.think, s.pins, s.ownModel]).toEqual(['small', false, undefined, 'small']);
  });

  it('runs on a model of this machine as before', async () => {
    const s = tainted();
    await turn(s, 'Plan it', { model: 'big' });
    expect(ollama.requests.map((r) => r.model)).toEqual(['big']);
  });
});

describe('advice about the model in a command’s turn (#500)', () => {
  const FILE = "This command's file names the model, so change its `model:` line instead.";

  it('points at the command’s file, where /model would change nothing', async () => {
    const s = session();
    ollama.responder = () => ({ error: { status: 404, message: "model 'gone' not found" } });
    await expect(turn(s, 'Plan it', { model: 'gone' })).rejects.toThrow(FILE);
    ollama.responder = () => ({ content: '' });
    expect(notices(await turn(s, 'Plan it', { model: 'big' })).map((n) => n.text)).toContainEqual(
      expect.stringMatching(/\/model\..*file names the model, so change its `model:` line instead\.$/),
    );
  });

  it('stays as it is on the conversation’s own model', async () => {
    const s = session();
    ollama.responder = () => ({ content: '' });
    for (const pins of [{}, { think: true }])
      expect(JSON.stringify(notices(await turn(s, 'Plan it', pins)))).not.toContain('file names the model');
  });
});
