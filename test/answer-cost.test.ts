import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { AgentEvent, Session } from '../src/agent/session';
import { eventJson, runHeadless } from '../src/cli/headless';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { agentEventSchema } from '../src/engine/protocol/events';
import {
  EMPTY_TURN_STATS_STATE,
  foldTurnStats,
  formatRequestRows,
  formatTurnLine,
  summarizeTurn,
} from '../src/interaction/turnstats';
import type { BackendError, ChatRequest, RequestMetrics } from '../src/llm/backend';
import { resetCalibrationCache } from '../src/llm/calibration';
import { LlamaServerBackend } from '../src/llm/llamaserver';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';
import { captureFromSession, liveSource } from '../src/memory/capture';
import { agentsDir } from '../src/paths';
import { serverAddress, startServer } from '../src/serve';
import * as store from '../src/store/db';
import {
  onTelemetry,
  readTelemetry,
  SessionPerf,
  type SideRecord,
  setTelemetry,
  type TelemetryRecord,
} from '../src/telemetry';
import { perfReport, statsByModel, statsReport } from '../src/telemetry/perf';
import { costText, formatUsd, sumCosts } from '../src/util/cost';
import { held, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { digestReply, isDigestRequest } from './side-requests';

/** What an answer cost, from OpenRouter's usage to every place that says it. Every server here is a fake on port 0. */

const router = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(() => Promise.all([router.start(), llama.start()]));
afterAll(() => {
  router.close();
  llama.close();
});
beforeEach(() => resetCalibrationCache());
afterEach(() => {
  vi.unstubAllGlobals();
  setProviders(DEFAULT_PROVIDERS);
  router.reset();
  llama.reset();
});

const cost = (usd: unknown, more: object = {}) => ({ usage: { cost: usd, ...more } });

describe('formatUsd', () => {
  it.each([
    [0.0042, '$0.0042'],
    [0.004, '$0.0040'],
    [0.00123456, '$0.0012'],
    [0.0001, '$0.00010'],
    [0.00994, '$0.0099'],
    // Rounds up to a cent, so it is written as one.
    [0.00996, '$0.01'],
    [0.01, '$0.01'],
    [0.128, '$0.13'],
    [12, '$12.00'],
    [1234.5, '$1,234.50'],
    [0.00009, 'under $0.0001'],
    [1e-9, 'under $0.0001'],
    [0, '$0.00'],
  ])('writes %d as %s', (usd, text) => expect(formatUsd(usd)).toBe(text));

  it('never writes an exponent', () => {
    for (let e = -12; e <= 24; e++) expect(formatUsd(3.7 * 10 ** e)).not.toMatch(/\de/i);
  });
});

describe('costText', () => {
  it('says "at least" when a provider did not say what all of it cost', () => {
    expect(costText({ costUsd: 0.0042 })).toBe('$0.0042');
    expect(costText({ costUsd: 0.0042, costUnknown: true })).toBe('at least $0.0042');
  });

  it('says nothing when nothing was reported, or only that it was at least next to nothing', () => {
    expect(costText({})).toBeUndefined();
    expect(costText({ costUnknown: true })).toBeUndefined();
    expect(costText({ costUsd: 0, costUnknown: true })).toBeUndefined();
    expect(costText({ costUsd: 0.00005, costUnknown: true })).toBeUndefined();
  });
});

describe('sumCosts', () => {
  it('leaves out what is no cost, and has no cost when none was reported', () => {
    const bad = [-1, Number.NaN, Number.POSITIVE_INFINITY, '0.5', null].map((costUsd) => ({ costUsd }) as never);
    expect(sumCosts([...bad, { costUsd: 0.25 }, { costUsd: 0.5 }])).toEqual({ costUsd: 0.75 });
    expect(sumCosts(bad)).toEqual({});
    expect(sumCosts([{}, { costUnknown: true }])).toEqual({ costUnknown: true });
  });
});

const remote = (over: Partial<RemoteModel> = {}): RemoteModel => ({
  provider: 'openrouter',
  kind: 'openai',
  id: 'm',
  baseUrl: `${router.base}/v1`,
  apiKey: 'k',
  keyHint: 'quail setup openrouter',
  headers: {},
  body: {},
  ...over,
});

/** The metrics of one request to a provider, whose fake answers with `reply`. */
async function metricsOf(reply: Reply, r = remote()): Promise<RequestMetrics> {
  router.script = [reply];
  const req: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  for await (const ev of new OpenAIBackend(r).chat(req)) if (ev.type === 'done') return ev.metrics;
  throw new Error('no reply');
}

/** A provider elsewhere, whose address is a name that leads to the fake. */
function elsewhere(provider: string): RemoteModel {
  const real = fetch;
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    real(url.replace('https://hosted.test', router.base), init),
  );
  return remote({ provider, baseUrl: 'https://hosted.test/v1' });
}

describe('a request to OpenRouter', () => {
  it('keeps the cost its usage reports, a free one included, and asks for it with nothing extra', async () => {
    expect(await metricsOf({ content: 'ok', ...cost(0.0042, { is_byok: false }) })).toMatchObject({ costUsd: 0.0042 });
    expect(Object.keys(router.requests[0]).sort()).toEqual(['messages', 'model', 'stream', 'stream_options']);
    expect(router.requests[0].stream_options).toEqual({ include_usage: true });
    expect(await metricsOf({ content: 'ok', ...cost(0) })).toMatchObject({ costUsd: 0 });
  });

  it("does not add what the upstream provider charged OpenRouter, but does add what it bills the owner's own key", async () => {
    const upstream = { cost_details: { upstream_inference_cost: 0.02 } };
    expect((await metricsOf({ content: 'ok', ...cost(0.02, { is_byok: false, ...upstream }) })).costUsd).toBe(0.02);
    expect((await metricsOf({ content: 'ok', ...cost(0.001, { is_byok: true, ...upstream }) })).costUsd).toBeCloseTo(
      0.021,
    );
  });

  it('takes a fee with no word on what the provider bills for no cost', async () => {
    const m = await metricsOf({ content: 'ok', ...cost(0, { is_byok: true }) }, elsewhere('openrouter'));
    expect(m).not.toHaveProperty('costUsd');
    expect(m.costUnknown).toBe(true);
  });

  it.each([-0.1, null, '0.0042', { total_cost: 1 }])('has no cost when it reports %j', async (bad) => {
    const m = await metricsOf({ content: 'ok', ...cost(bad) }, elsewhere('openrouter'));
    expect(m).not.toHaveProperty('costUsd');
    expect(m.costUnknown).toBe(true);
  });
});

describe('a request that ends in an error', () => {
  /** What the request's error says it cost, when the provider answers with these events and then `fails`. */
  async function costOfError(events: object[], fails?: Error): Promise<unknown> {
    const sse = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(sse));
        if (fails) setTimeout(() => c.error(fails), 5);
        else c.close();
      },
    });
    vi.stubGlobal('fetch', async () => new Response(body));
    const backend = new OpenAIBackend(remote({ baseUrl: 'https://hosted.test/v1' }));
    try {
      for await (const _ of backend.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }));
    } catch (e) {
      return (e as BackendError).cost;
    }
    throw new Error('no error');
  }
  const some = { choices: [{ delta: { content: 'Half an ans' } }] };
  const usage = { choices: [], usage: { cost: 0.02 } };
  const timedOut = Object.assign(new Error('terminated'), { cause: { code: 'UND_ERR_BODY_TIMEOUT' } });

  it('has the cost when the reply can not be read', async () => {
    expect(await costOfError([some, usage, '{"choices":[{"del}' as never])).toEqual({ costUsd: 0.02 });
    expect(await costOfError([some, '{"choices":[{"del}' as never])).toEqual({ costUnknown: true });
  });

  it('has the cost when the server stops sending', async () => {
    expect(await costOfError([some, usage], timedOut)).toEqual({ costUsd: 0.02 });
    expect(await costOfError([some], timedOut)).toEqual({ costUnknown: true });
  });

  it('is unknown when the server took the request and then sent nothing', async () => {
    expect(await costOfError([], timedOut)).toEqual({ costUnknown: true });
    expect(await costOfError([], new TypeError('terminated'))).toEqual({ costUnknown: true });
  });

  it('is none when the provider answered with an error', async () => {
    expect(await costOfError([{ error: { code: 429, message: 'busy' } }])).toBeUndefined();
  });

  it('is unknown when the connection broke before an answer, and none when there was no connection', async () => {
    const failsWith = async (code: string) => {
      vi.stubGlobal('fetch', async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code } });
      });
      const backend = new OpenAIBackend(remote({ baseUrl: 'https://hosted.test/v1' }));
      const chat = backend.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] });
      return (await chat.next().catch((e: BackendError) => e)) as BackendError;
    };
    for (const code of ['UND_ERR_SOCKET', 'ECONNRESET', 'UND_ERR_HEADERS_TIMEOUT'])
      expect((await failsWith(code)).cost, code).toEqual({ costUnknown: true });
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT'])
      expect((await failsWith(code)).cost, code).toBeUndefined();
  });
});

describe('a request to another server', () => {
  it("does not take another provider's cost for US$", async () => {
    const m = await metricsOf({ content: 'ok', ...cost(12) }, elsewhere('corp'));
    expect(m).not.toHaveProperty('costUsd');
    expect(m.costUnknown).toBe(true);
  });

  it('costs nothing on this machine, and nothing is unknown about that', async () => {
    const here = await metricsOf({ content: 'ok', ...cost(12) }, remote({ provider: 'lmstudio' }));
    llama.script = [{ content: 'ok', ...cost(12) }];
    const backend = new LlamaServerBackend(
      remote({ provider: 'local', kind: 'llama-server', baseUrl: `${llama.base}/v1` }),
    );
    let local: RequestMetrics | undefined;
    for await (const ev of backend.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }))
      if (ev.type === 'done') local = ev.metrics;
    for (const m of [here, local]) {
      expect(m).toBeDefined();
      expect(m).not.toHaveProperty('costUsd');
      expect(m).not.toHaveProperty('costUnknown');
    }
  });
});

describe('a turn', () => {
  const records: TelemetryRecord[] = [];
  let off: () => void;
  beforeEach(() => {
    const data = mkdtempSync(join(tmpdir(), 'quail-cost-data-'));
    vi.stubEnv('QUAIL_DATA_DIR', data);
    vi.stubEnv('QUAIL_DB', join(data, 't.db'));
    vi.stubEnv('QUAIL_TELEMETRY', undefined);
    store.closeDb();
    setTelemetry(true);
    records.length = 0;
    off = onTelemetry((r) => records.push(r));
  });
  afterEach(() => {
    off();
    setTelemetry(false);
    store.closeDb();
    vi.unstubAllEnvs();
  });

  async function session(patch: Partial<Config> = {}, mode: Mode = 'code'): Promise<Session> {
    const { createSession } = await import('../src/modes');
    const model = 'openrouter/m';
    const config: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      escalateAfter: 0,
      local: { ...DEFAULTS.local, start: false },
      images: { ...DEFAULTS.images, local: false }, // a picture drawn on this Mac costs nothing
      models: { ...DEFAULTS.models, chat: model, code: model, heavy: '', fast: model, embed: '' },
      ...patch,
    };
    config.providers = {
      ...config.providers,
      openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'k' },
      llama: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
    };
    setProviders(config.providers);
    const s = createSession({ config, mode, cwd: mkdtempSync(join(tmpdir(), 'quail-cost-')), model });
    s.hostedRetryMs = 1;
    return s;
  }

  /** A session whose provider is elsewhere, so that a request it says nothing about has an unknown cost. */
  async function hosted(patch: Partial<Config> = {}, mode: Mode = 'code'): Promise<Session> {
    const s = await session(patch, mode);
    const { baseUrl } = elsewhere('openrouter');
    setProviders({ ...s.config.providers, openrouter: { baseUrl, apiKey: 'k' } });
    return s;
  }

  /** The events of a turn, of one that throws too; `watch` sees each as it comes, and may stop the turn. */
  async function run(
    s: Session,
    watch: (e: AgentEvent, stop: AbortController) => void = () => {},
    stop = new AbortController(),
    text = 'hi',
  ) {
    const evs: AgentEvent[] = [];
    try {
      for await (const e of s.run(text, { signal: stop.signal, approve: async () => 'yes', ownWords: text })) {
        evs.push(e);
        watch(e, stop);
      }
    } catch {}
    return evs;
  }
  const answers = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'assistant' ? [e] : []));
  /** The turn as a page folds it from its frames. */
  const statsOf = (evs: AgentEvent[]) =>
    [{ seq: 0, controller: { kind: 'turn.started', turnId: 't' } }, ...evs.map((event, i) => ({ seq: i + 1, event }))]
      .map((frame) => JSON.parse(JSON.stringify(frame)))
      .reduce(foldTurnStats, EMPTY_TURN_STATS_STATE).turns.t;
  const turnOf = (evs: AgentEvent[]) => summarizeTurn(statsOf(evs));
  const rowsOf = (evs: AgentEvent[]) => formatRequestRows(statsOf(evs));

  /** Takes off what a headless run hangs on this process, which would end with it. */
  function listeners() {
    const on = [
      [process, 'SIGINT'],
      [process.stdout, 'error'],
      [process.stdout, 'close'],
    ] as const;
    const before = on.map(([from, name]) => (from as NodeJS.EventEmitter).listeners(name));
    const { exitCode } = process;
    return () => {
      process.exitCode = exitCode;
      for (const [i, [from, name]] of on.entries())
        for (const heard of (from as NodeJS.EventEmitter).listeners(name))
          if (!before[i].includes(heard)) (from as NodeJS.EventEmitter).off(name, heard as () => void);
    };
  }

  /** The usage that `quail -p` ends with after these events. */
  async function headlessUsage(s: Session, evs: AgentEvent[], format: 'json' | 'stream-json' = 'json') {
    const out: string[] = [];
    const tidy = listeners();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => out.push(String(chunk)) > 0);
    s.run = async function* () {
      yield* evs;
    } as typeof s.run;
    try {
      await runHeadless(s, { text: 'hi' }, format);
    } finally {
      tidy();
      vi.restoreAllMocks();
    }
    const printed = out.join('');
    return JSON.parse(format === 'json' ? printed : (printed.trim().split('\n').at(-1) ?? '')).usage;
  }

  /** What `quail stats` and Health say that every model cost, from the records of this test alone. */
  const statsCost = () => costText(sumCosts(statsByModel(readTelemetry())));

  /** Every place that says what the turn cost says `text`: the line, /perf, `quail stats` and the usage of `quail -p`. */
  async function costsEverywhere(s: Session, evs: AgentEvent[], text: string) {
    expect(costText(turnOf(evs))).toBe(text);
    expect(statsCost()).toBe(text);
    expect(formatTurnLine(turnOf(evs))?.split(' · ').at(-1)).toBe(text);
    expect(perfReport(s)).toContain(`| Cost | ${text} |`);
    const { cost_usd, cost_incomplete } = await headlessUsage(s, evs);
    expect(costText({ costUsd: cost_usd, ...(cost_incomplete ? { costUnknown: true } : {}) })).toBe(text);
  }

  const readCall: Reply = { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] };
  const taskCall: Reply = {
    tool_calls: [{ function: { name: 'task', arguments: { task: 'Look for it', agent: 'explore' } } }],
  };
  const report: Reply = { content: JSON.stringify({ conclusion: 'Found it.', evidence: [], files: [] }) };
  /** Whether a request is the one that decides, before the answer, if the web is searched for it. */
  const isDecision = (r: Record<string, unknown>) =>
    JSON.stringify(r.messages).includes("Decide whether answering the user's latest message needs a web search.");
  const noSearch: Reply = { content: '{"search":false,"query":""}' };
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
  const pictureCall = (args: object = { name: 'generate_image', arguments: { prompt: 'a quail' } }): Reply => ({
    tool_calls: [{ function: args as never }],
  });
  /** In code mode the tool is one of the extra ones, which are run through call_tool. */
  const pictureInCode = pictureCall({
    name: 'call_tool',
    arguments: { name: 'generate_image', arguments: { prompt: 'a quail' } },
  });
  const FACT = 'Has a beagle named Pepper.';
  const memoryCall: Reply = {
    tool_calls: [{ function: { name: 'memory', arguments: { action: 'save', text: FACT } } }],
  };
  /** What the fast model says of a fact that is to be saved: what kind it is. */
  const sorted: Reply = { content: '{"kind":"relationship","sensitive":false,"entities":[]}' };
  /** A picture, as OpenRouter answers with one: in one piece. */
  const picture = (usage?: object): Reply => ({
    whole: 'json',
    body: {
      choices: [{ message: { content: '', images: [{ image_url: { url: PNG } }] } }],
      ...(usage ? { usage } : {}),
    },
  });
  /** A try that is out of tokens before it has answered. */
  const onlyThought = (usd: number): Reply => ({ thinking: 'Hm, let me see.', doneReason: 'length', ...cost(usd) });

  it('sums what its requests cost, for the line, /perf and quail stats', async () => {
    const s = await session();
    router.script = [
      { ...readCall, ...cost(0.0031) },
      { content: 'Nothing there.', ...cost(0.0011) },
    ];
    const evs = await run(s);
    expect(turnOf(evs).costUsd).toBeCloseTo(0.0042);
    expect(formatTurnLine(turnOf(evs))).toMatch(/ · \$0\.0042$/);
    expect(records.map((r) => r.costUsd)).toEqual([0.0031, 0.0011]);
    expect(perfReport(s)).toContain('| Cost | $0.0042 |');
    expect(statsReport(statsByModel(records), 7)).toContain('\n  cost    $0.0042\n');
  });

  it('passes the cost of a request through the protocol to a page', async () => {
    const s = await session();
    router.script = [{ content: 'ok', ...cost(0.0042) }];
    const [ev] = answers(await run(s));
    expect(agentEventSchema.parse(ev)).toMatchObject({ stats: { metrics: { costUsd: 0.0042 } } });
  });

  it('counts a reply that its token limit cut short', async () => {
    const s = await session();
    router.script = [{ content: 'Half an ans', doneReason: 'length', ...cost(0.02) }];
    expect(turnOf(await run(s)).costUsd).toBe(0.02);
  });

  it('counts a try whose thinking ran out of tokens, apart from the reply that came after it', async () => {
    const s = await session();
    router.script = [onlyThought(0.03), { content: 'hello', ...cost(0.01) }];
    const evs = await run(s);
    expect(turnOf(evs)).toMatchObject({ requests: 1 });
    expect(answers(evs).map((e) => e.stats.metrics.costUsd)).toEqual([0.01]);
    expect(records.map((r) => r.costUsd)).toEqual([0.03, 0.01]);
    expect(rowsOf(evs)).toEqual([expect.stringMatching(/^#1 .* · \$0\.01$/), 'also $0.03: dropped replies']);
    await costsEverywhere(s, evs, '$0.04');
  });

  it('counts tries that no reply came after', async () => {
    const s = await session();
    router.script = [{ ...readCall, ...cost(0.01) }, onlyThought(0.03), onlyThought(0.03)];
    const evs = await run(s);
    expect(evs.filter((e) => e.type === 'notice' && e.ends)).toHaveLength(1);
    await costsEverywhere(s, evs, '$0.07');
  });

  it('counts the tries of a turn that ends in an error', async () => {
    const s = await session();
    const broken: Reply = { thinking: 'Hm, let me see.', doneReason: 'error', ...cost(0.03) };
    router.script = [{ ...readCall, ...cost(0.01) }, broken, broken];
    const evs = await run(s);
    expect(router.requests).toHaveLength(3);
    expect(answers(evs)).toHaveLength(1);
    await costsEverywhere(s, evs, '$0.07');
  });

  it('counts a try that the provider broke off and still charged for', async () => {
    const s = await session();
    router.script = [
      { thinking: 'Hm, let me see.', doneReason: 'error', ...cost(0.03) },
      { content: 'hello', ...cost(0.01) },
    ];
    const evs = await run(s);
    expect(answers(evs)).toHaveLength(1);
    expect(records.map((r) => r.costUsd)).toEqual([0.03, 0.01]);
    expect(records[0]).toMatchObject({ model: 'openrouter/m', promptTokens: 0, decodeTokens: 0 });
    await costsEverywhere(s, evs, '$0.04');
  });

  it('is "at least" when a try broke off and its provider never said what it cost', async () => {
    const s = await hosted();
    router.script = [
      { content: 'Half an ans', truncate: true },
      { content: 'hello', ...cost(0.01) },
    ];
    const evs = await run(s);
    expect(rowsOf(evs).at(-1)).toBe('also an unknown amount: dropped replies');
    await costsEverywhere(s, evs, 'at least $0.01');
  });

  it('is "at least" when quail gave up on a provider that sent nothing', async () => {
    const s = await hosted({ watchdog: { ...DEFAULTS.watchdog, requestSec: 0.1 } });
    router.script = [{ hang: true }, { content: 'hello', ...cost(0.01) }];
    const evs = await run(s);
    expect(records.map((r) => r.watchdog)).toEqual(['timeout', undefined]);
    await costsEverywhere(s, evs, 'at least $0.01');
  });

  it('is "at least" when the owner stops a reply that had begun', async () => {
    const s = await hosted();
    router.script = [
      { ...readCall, ...cost(0.01) },
      { content: 'word '.repeat(200), delayMs: 5 },
    ];
    const evs = await run(s, (e, stop) => e.type === 'text' && stop.abort());
    expect(answers(evs)).toHaveLength(1);
    expect(records.at(-1)).toMatchObject({ costUnknown: true, wallMs: expect.any(Number) });
    await costsEverywhere(s, evs, 'at least $0.01');
  });

  it('is exact when the owner stops it between two requests, and has no cost when a local model is stopped', async () => {
    const s = await hosted();
    router.script = [{ ...readCall, ...cost(0.01) }];
    await costsEverywhere(s, await run(s, (e, stop) => e.type === 'tool_end' && stop.abort()), '$0.01');
    records.length = 0;
    const local = await session();
    local.model = 'llama/m';
    llama.script = [{ content: 'word '.repeat(200), delayMs: 5 }];
    expect(turnOf(await run(local, (e, stop) => e.type === 'text' && stop.abort()))).not.toHaveProperty('costUnknown');
    expect(local.perf.cost).toEqual({});
    expect(records).toEqual([]);
  });

  describe('that runs a subagent', () => {
    it('counts all that the subagent asked for, its report too', async () => {
      const s = await session();
      router.script = [
        { ...taskCall, ...cost(0.01) },
        { ...readCall, ...cost(0.02) },
        { content: 'Found it.', ...cost(0.03) },
        { ...report, ...cost(0.04) },
        { content: 'Done.', ...cost(0.05) },
      ];
      const evs = await run(s);
      expect(turnOf(evs)).toMatchObject({ requests: 2 });
      expect(rowsOf(evs).at(-1)).toBe('also $0.09: subagents');
      await costsEverywhere(s, evs, '$0.15');
    });

    it('counts one that failed', async () => {
      const s = await session();
      router.script = [
        { ...taskCall, ...cost(0.01) },
        { ...readCall, ...cost(0.02) },
        { error: { status: 400, message: 'no such thing' } },
        { content: 'Done.', ...cost(0.05) },
      ];
      const evs = await run(s);
      expect(evs.find((e) => e.type === 'tool_end')).toMatchObject({ name: 'task', result: { isError: true } });
      await costsEverywhere(s, evs, '$0.08');
    });

    it('counts one that was stopped, as "at least"', async () => {
      const s = await hosted();
      router.script = [
        { ...taskCall, ...cost(0.01) },
        { ...readCall, ...cost(0.02) },
        { content: 'word '.repeat(200), delayMs: 5 },
      ];
      const stop = new AbortController();
      router.responder = () => {
        if (router.requests.length === 3) setTimeout(() => stop.abort(), 40);
        return undefined;
      };
      const evs = await run(s, undefined, stop);
      expect(router.requests).toHaveLength(3);
      await costsEverywhere(s, evs, 'at least $0.03');
    });

    it('costs nothing more when the subagent runs on this machine', async () => {
      const s = await hosted({ models: { ...DEFAULTS.models, code: 'openrouter/m', heavy: '', agent: 'llama/m' } });
      router.script = [
        { ...taskCall, ...cost(0.01) },
        { content: 'Done.', ...cost(0.05) },
      ];
      llama.script = [{ content: 'Found it.' }, report];
      const evs = await run(s);
      expect(llama.requests).toHaveLength(2);
      expect(rowsOf(evs)).toHaveLength(2);
      await costsEverywhere(s, evs, '$0.06');
    });
  });

  describe('that is searched for before it is answered', () => {
    const always = { grounding: 'always' } as const;
    /** Answers the decision with `reply`, whatever else is asked. */
    const decide = (reply: Reply) => (router.responder = (r) => (isDecision(r) ? reply : undefined));

    it.each(['ask', 'chat'] as const)('counts the decision whether to search, in %s mode', async (mode) => {
      const s = await hosted(always, mode);
      decide({ ...noSearch, ...cost(0.02) });
      router.script = [{ content: 'hello', ...cost(0.01) }];
      const evs = await run(s);
      expect(router.requests.map(isDecision)).toEqual([true, false]);
      // Nothing is asked for on account of the cost: what is sent is what was sent before it was counted.
      const { messages, ...sent } = router.requests[0];
      expect(messages).toHaveLength(2);
      expect(sent).toEqual({
        model: 'm',
        stream: true,
        stream_options: { include_usage: true },
        temperature: 0,
        response_format: { type: 'json_schema', json_schema: { name: 'output', schema: expect.any(Object) } },
        reasoning: { enabled: false },
      });
      expect(turnOf(evs)).toMatchObject({ requests: 1 });
      expect(rowsOf(evs)).toEqual([expect.stringMatching(/^#1 .* · \$0\.01$/), 'also $0.02: web search decision']);
      await costsEverywhere(s, evs, '$0.03');
    });

    it.each<[string, Reply]>([
      ['says nothing of its cost', noSearch],
      ['breaks off', { content: '{"search":fal', truncate: true }],
      ['drops the connection before it answers', { dropConnection: true }],
    ])('is "at least" when the decision %s', async (_, reply) => {
      const s = await hosted(always, 'ask');
      decide(reply);
      router.script = [{ content: 'hello', ...cost(0.01) }];
      const evs = await run(s);
      expect(rowsOf(evs).at(-1)).toBe('also an unknown amount: web search decision');
      await costsEverywhere(s, evs, 'at least $0.01');
    });

    it('is exact when the provider refused to decide', async () => {
      const s = await hosted(always, 'ask');
      decide({ error: { status: 400, message: 'no such format' } });
      router.script = [{ content: 'hello', ...cost(0.01) }];
      await costsEverywhere(s, await run(s), '$0.01');
    });

    it('is unknown when the owner stops the decision', async () => {
      const s = await hosted(always, 'ask');
      const stop = new AbortController();
      router.responder = () => {
        setTimeout(() => stop.abort(), 40);
        return { hang: true };
      };
      const evs = await run(s, undefined, stop);
      expect(router.requests.map(isDecision)).toEqual([true]);
      expect(s.perf.cost).toEqual({ costUnknown: true });
      expect(statsByModel(readTelemetry())).toMatchObject([{ model: 'openrouter/m', costUnknown: true }]);
      expect(perfReport(s)).toBe('_No replies yet in this session. What it has cost so far was not reported._');
      expect(await headlessUsage(s, evs)).toMatchObject({ cost_incomplete: true });
    });

    it('is in /perf when the owner stops the turn between the decision and the answer', async () => {
      const s = await hosted(always, 'ask');
      decide({ ...noSearch, ...cost(0.02) });
      const evs = await run(s, (e, stop) => e.type === 'spent' && stop.abort());
      expect(answers(evs)).toEqual([]);
      expect(perfReport(s)).toBe('_No replies yet in this session. It has cost $0.02 so far._');
      expect(statsCost()).toBe('$0.02');
    });

    it.each<[string, Reply]>([
      ['decides', noSearch],
      ['breaks off', { content: '{"sea', truncate: true }],
    ])('costs nothing more when a model on this machine %s', async (_, reply) => {
      const s = await hosted(
        { ...always, models: { ...DEFAULTS.models, fast: 'llama/m', heavy: '', embed: '' } },
        'ask',
      );
      llama.script = [reply];
      router.script = [{ content: 'hello', ...cost(0.01) }];
      const evs = await run(s);
      expect(llama.requests.map(isDecision)).toEqual([true]);
      expect(rowsOf(evs)).toHaveLength(1);
      await costsEverywhere(s, evs, '$0.01');
    });

    it('is counted once through quail serve, whose clients get the event', async () => {
      const s = await session(always, 'ask');
      decide({ ...noSearch, ...cost(0.02) });
      router.script = [{ content: 'hello', ...cost(0.01) }];
      const server = await startServer(
        { ...s.config, models: { ...s.config.models, ask: 'openrouter/m' } },
        {
          port: 0,
          token: 't',
          root: s.cwd,
        },
      );
      try {
        const post = (path: string, body: object) =>
          fetch(`${serverAddress(server)}${path}`, {
            method: 'POST',
            headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          });
        const { id } = (await (await post('/sessions', { mode: 'ask', cwd: s.cwd })).json()) as { id: string };
        const evs = (await (await post(`/sessions/${id}/messages`, { input: 'hi' })).text())
          .split('\n\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line.slice('data: '.length)));
        expect(evs.at(-1)).toEqual({ type: 'end' });
        expect(evs.filter((e) => e.type === 'spent')).toEqual([
          { type: 'spent', on: 'search_decision', costUsd: 0.02 },
        ]);
        expect(costText(turnOf(evs))).toBe('$0.03');
      } finally {
        server.close();
      }
    });
  });

  describe('that makes a picture', () => {
    it('counts it', async () => {
      const s = await hosted({}, 'chat');
      router.script = [
        { ...pictureCall(), ...cost(0.01) },
        picture({ cost: 0.04 }),
        { content: 'Here it is.', ...cost(0.02) },
      ];
      const evs = await run(s);
      expect(evs.find((e) => e.type === 'tool_end')?.result.shownImages).toHaveLength(1);
      expect(turnOf(evs)).toMatchObject({ requests: 2 });
      expect(rowsOf(evs).at(-1)).toBe('also $0.04: pictures');
      await costsEverywhere(s, evs, '$0.07');
    });

    it('is "at least" when nothing says what the picture cost', async () => {
      const s = await hosted({}, 'chat');
      router.script = [{ ...pictureCall(), ...cost(0.01) }, picture(), { content: 'Here it is.', ...cost(0.02) }];
      await costsEverywhere(s, await run(s), 'at least $0.03');
    });

    it('is "at least" when the owner stops the picture', async () => {
      const s = await hosted({}, 'chat');
      router.script = [{ ...pictureCall(), ...cost(0.01) }, { hang: true }];
      const stop = new AbortController();
      router.responder = () => {
        if (router.requests.length === 2) setTimeout(() => stop.abort(), 40);
        return undefined;
      };
      await costsEverywhere(s, await run(s, undefined, stop), 'at least $0.01');
    });

    it('counts one that a subagent made once, with the rest of what the subagent cost', async () => {
      mkdirSync(agentsDir(), { recursive: true });
      const file = join(agentsDir(), 'painter.md');
      writeFileSync(file, '---\ndescription: Paints\ntools: generate_image\n---\nYou paint.');
      const s = await hosted();
      const paint = { name: 'task', arguments: { task: 'Paint a quail', agent: 'painter' } };
      router.script = [
        { tool_calls: [{ function: paint }], ...cost(0.01) },
        { ...pictureInCode, ...cost(0.02) },
        picture({ cost: 0.04 }),
        { content: 'Painted.', ...cost(0.08) },
        { ...report, ...cost(0.16) },
        { content: 'Done.', ...cost(0.32) },
      ];
      const evs = await run(s);
      expect(router.requests).toHaveLength(6);
      expect(evs.filter((e) => e.type === 'spent')).toEqual([
        { type: 'spent', on: 'subagents', costUsd: expect.closeTo(0.3) },
      ]);
      await costsEverywhere(s, evs, '$0.63');
    });
  });

  describe('that saves a memory', () => {
    const facts = () => store.allMemories(-1).map((m) => m.text);

    it('counts sorting the fact', async () => {
      const s = await hosted({}, 'chat');
      router.script = [
        { ...memoryCall, ...cost(0.01) },
        { ...sorted, ...cost(0.04) },
        { content: 'Noted.', ...cost(0.02) },
      ];
      const evs = await run(s);
      expect(facts()).toEqual([FACT]);
      expect(turnOf(evs)).toMatchObject({ requests: 2 });
      expect(rowsOf(evs).at(-1)).toBe('also $0.04: memory');
      await costsEverywhere(s, evs, '$0.07');
    });

    it('counts comparing it with a similar one as well, each with a record of its own', async () => {
      const s = await hosted({}, 'chat');
      store.addMemory('Has a dog named Pepper.');
      router.script = [
        { ...memoryCall, ...cost(0.01) },
        { content: '{"match":1,"relation":"update"}', ...cost(0.08) },
        { ...sorted, ...cost(0.04) },
        { content: 'Noted.', ...cost(0.02) },
      ];
      const evs = await run(s);
      expect(facts()).toEqual([FACT]);
      expect(evs.filter((e) => e.type === 'spent')).toEqual([
        { type: 'spent', on: 'memory', costUsd: expect.closeTo(0.12) },
      ]);
      expect(readTelemetry().flatMap((r) => ('side' in r ? [[r.side, r.model, r.costUsd]] : []))).toEqual([
        ['memory', 'openrouter/m', 0.08],
        ['memory', 'openrouter/m', 0.04],
      ]);
      await costsEverywhere(s, evs, '$0.15');
    });

    it('is "at least" when sorting it broke off, and the fact is saved all the same', async () => {
      const s = await hosted({}, 'chat');
      router.script = [
        { ...memoryCall, ...cost(0.01) },
        { content: '{"kind":', truncate: true },
        { content: 'Noted.', ...cost(0.02) },
      ];
      const evs = await run(s);
      expect(facts()).toEqual([FACT]);
      await costsEverywhere(s, evs, 'at least $0.03');
    });

    it('is counted in the turn that the owner stopped while the fact was being sorted', async () => {
      const s = await hosted({}, 'chat');
      const sorting = held();
      const stop = new AbortController();
      router.script = [
        { ...memoryCall, ...cost(0.01) },
        { ...sorted, until: sorting.until, ...cost(0.04) },
      ];
      router.responder = () => {
        if (router.requests.length === 2) {
          stop.abort();
          sorting.release();
        }
        return undefined;
      };
      const evs = await run(s, undefined, stop);
      expect(facts()).toEqual([FACT]);
      await costsEverywhere(s, evs, '$0.05');
    });

    it('costs nothing more when the fast model is on this machine', async () => {
      const s = await hosted({ models: { ...DEFAULTS.models, fast: 'llama/m', heavy: '', embed: '' } }, 'chat');
      llama.script = [sorted];
      router.script = [
        { ...memoryCall, ...cost(0.01) },
        { content: 'Noted.', ...cost(0.02) },
      ];
      const evs = await run(s);
      expect(llama.requests).toHaveLength(1);
      expect(rowsOf(evs)).toHaveLength(2);
      await costsEverywhere(s, evs, '$0.03');
    });

    it('leaves out what is saved without being asked, after the turn', async () => {
      const s = await hosted({ memory: { ...DEFAULTS.memory, capture: 'auto' } }, 'chat');
      router.script = [{ content: 'Nice name.', ...cost(0.01) }];
      const evs = await run(s, undefined, undefined, 'I have a beagle named Pepper.');
      router.responder = (r) =>
        JSON.stringify(r.response_format).includes('entities')
          ? { ...sorted, ...cost(0.04) }
          : { content: JSON.stringify({ facts: [FACT] }), ...cost(0.08) };
      const asked = router.requests.length;
      await captureFromSession(s.config, liveSource(s));
      expect(facts()).toEqual([FACT]);
      expect(router.requests.length).toBeGreaterThan(asked);
      await costsEverywhere(s, evs, '$0.01');
    });
  });

  describe('that makes room for itself', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i} lorem ipsum dolor sit amet.`).join(' ');
    const facts = JSON.stringify({ task: 'look', constraints: [], decisions: [], files: [], progress: 'read' });
    const talk = Array.from({ length: 6 }, (_, i) => [
      { role: 'user' as const, content: `question ${i}: ${words(300)}` },
      { role: 'assistant' as const, content: `answer ${i}: ${words(300)}` },
    ]).flat();
    const summary: Reply = { content: facts, ...cost(0.05) };

    it('counts the summary, and once', async () => {
      const s = await session({ context: { default: 32768 } });
      s.conversation = Conversation.load({ messages: talk });
      s.lastPromptTokens = 28_000;
      router.responder = (r) => (r.response_format ? summary : undefined);
      router.script = [{ content: 'Done.', ...cost(0.01) }];
      const evs = await run(s);
      expect(evs.some((e) => e.type === 'compacted')).toBe(true);
      expect(router.requests).toHaveLength(2);
      expect(rowsOf(evs).at(-1)).toBe('also $0.05: summaries');
      await costsEverywhere(s, evs, '$0.06');
    });

    it('counts the digests of old tool output', async () => {
      const s = await session({ context: { default: 8192 } });
      const big = Array.from({ length: 400 }, (_, i) => `line ${i}: lorem ipsum dolor sit amet`).join('\n');
      const read = (path: string) => [
        {
          role: 'assistant' as const,
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path } } }],
        },
        { role: 'tool' as const, tool_name: 'read_file', content: big },
      ];
      s.conversation = Conversation.load({
        messages: [
          { role: 'user', content: 'read them' },
          ...read('a'),
          ...read('b'),
          { role: 'assistant', content: 'read both' },
        ],
      });
      s.lastPromptTokens = 8000;
      router.responder = (r) =>
        isDigestRequest(r as never) ? { ...digestReply(r as never), ...cost(0.02) } : undefined;
      router.script = [{ content: 'Done.', ...cost(0.01) }];
      const evs = await run(s);
      const digests = router.requests.filter((r) => isDigestRequest(r as never)).length;
      expect(digests).toBeGreaterThan(0);
      await costsEverywhere(s, evs, formatUsd(0.01 + 0.02 * digests));
    });

    it('leaves a /compact before it to /perf', async () => {
      const s = await session({ context: { default: 32768 } });
      s.conversation = Conversation.load({ messages: talk });
      router.script = [summary, { content: 'Done.', ...cost(0.01) }];
      expect(await s.compact()).toBe('compacted');
      expect(turnOf(await run(s)).costUsd).toBe(0.01);
      expect(costText(s.perf.cost)).toBe('$0.06');
    });

    it('is "at least" when the summary is stopped after it had begun', async () => {
      const s = await hosted({ context: { default: 32768 } });
      s.conversation = Conversation.load({ messages: talk });
      const stop = new AbortController();
      router.responder = () => {
        setTimeout(() => stop.abort(), 40);
        return { content: 'word '.repeat(200), delayMs: 5 };
      };
      await expect(s.compact(stop.signal)).rejects.toThrow();
      expect(s.perf.cost).toEqual({ costUnknown: true });
      expect(records.at(-1)).toMatchObject({ stepType: 'compaction', costUnknown: true });
    });
  });

  describe('on a local model that gets stuck', () => {
    /** The model runs one command over and over, a loop that asks the heavy model, which is at OpenRouter. */
    async function stuck(
      escalation: Config['escalation'],
      heavy: Reply[],
      { first = [], loops = 4, mode = 'code' }: { first?: Reply[]; loops?: number; mode?: Mode } = {},
    ) {
      const s = await session(
        {
          escalation,
          escalateAfter: 3,
          sandbox: false,
          checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
          models: {
            ...DEFAULTS.models,
            code: 'llama/m',
            chat: 'llama/m',
            heavy: 'openrouter/m',
            fast: 'openrouter/m',
            agent: 'openrouter/m',
            embed: '',
          },
          grounding: 'always',
        },
        mode,
      );
      s.model = 'llama/m';
      writeFileSync(join(s.cwd, 'log.txt'), 'FAIL test/app.test.js\n'.repeat(8)); // long enough to count as the same output
      const command = (n: number) => ({ name: 'run_command', arguments: { command: `cat log.txt; : ${n}` } });
      const loop = Array.from({ length: loops }, (_, n) => ({ tool_calls: [{ function: command(n) }] }));
      llama.script = [...first, ...loop];
      router.script = [...heavy];
      const evs = await run(s);
      expect(router.requests).toHaveLength(heavy.length);
      return { s, evs };
    }

    it('is what the hosted model it was handed to cost, and not "at least": the local one costs nothing', async () => {
      const { s, evs } = await stuck('handover', [{ content: 'Fixed.', ...cost(0.02) }]);
      expect(turnOf(evs)).toMatchObject({ requests: 5 });
      await costsEverywhere(s, evs, '$0.02');
    });

    it('counts the advice it asked for, though no hosted model answered', async () => {
      const { s, evs } = await stuck('consult', [{ content: 'Read log.txt.', decodeTokens: 500, ...cost(0.02) }]);
      expect(turnOf(evs)).toMatchObject({ requests: 5, outputTokens: 50 });
      expect(rowsOf(evs).filter((row) => row.includes('$'))).toEqual(['also $0.02: advice']);
      await costsEverywhere(s, evs, '$0.02');
    });

    it('gives no cost of the hosted model to the local reply after it handed the turn back', async () => {
      const { s, evs } = await stuck('handover', [onlyThought(0.03), onlyThought(0.05)]);
      const last = answers(evs).at(-1)!;
      expect(last.stats.metrics.backend).toBe('llama-server');
      expect(eventJson(last)?.usage).not.toHaveProperty('cost_usd');
      expect(rowsOf(evs).filter((row) => row.includes('$'))).toEqual(['also $0.08: dropped replies']);
      await costsEverywhere(s, evs, '$0.08');
    });

    /** What the heavy model is asked in both combined turns: advice, a try that is dropped, and the rest of the turn. */
    const heavyPart = [
      { content: 'Read log.txt.', ...cost(0.04) },
      onlyThought(0.08),
      { content: 'Fixed.', ...cost(0.16) },
    ];
    // Two modes, as no turn can hold every kind: subagents are code mode's, and the search decision is ask's and chat's.
    it.each<[Mode, string, Reply[], Reply[], string, string]>([
      [
        'code',
        'a subagent, a picture, advice, a dropped try and a handover',
        [{ content: 'Found it.', ...cost(0.01) }, { ...report, ...cost(0.02) }, picture({ cost: 0.32 })],
        [taskCall, pictureInCode],
        'also $0.47: subagents, advice, pictures, dropped replies',
        '$0.63',
      ],
      [
        'chat',
        'a search decision, a picture, a memory, advice, a dropped try and a handover',
        [{ ...noSearch, ...cost(0.02) }, picture({ cost: 0.32 }), { ...sorted, ...cost(0.64) }],
        [pictureCall(), memoryCall],
        'also $1.10: advice, web search decision, pictures, memory, dropped replies',
        '$1.26',
      ],
    ])('adds up in %s mode %s, the same everywhere', async (mode, _, before, first, row, total) => {
      const { s, evs } = await stuck('consult', [...before, ...heavyPart], { first, loops: 6, mode });
      expect(evs.some((e) => e.type === 'escalated')).toBe(true);
      expect(answers(evs).map((e) => e.stats.metrics.costUsd)).toEqual([
        ...Array(6 + first.length).fill(undefined),
        0.16,
      ]);
      expect(rowsOf(evs).filter((r) => r.includes('$'))).toEqual([expect.stringMatching(/ · \$0\.16$/), row]);
      await costsEverywhere(s, evs, total);
      expect(costText({ costUsd: (await headlessUsage(s, evs, 'stream-json')).cost_usd })).toBe(total);
      for (const e of evs) expect(agentEventSchema.safeParse(JSON.parse(JSON.stringify(e))).error).toBeUndefined();
    });
  });

  it('has no cost on a local model, in any of the places', async () => {
    const s = await session();
    s.model = 'llama/m';
    llama.script = [{ content: 'hello' }];
    const evs = await run(s);
    expect(formatTurnLine(turnOf(evs))).toBeDefined();
    expect(formatTurnLine(turnOf(evs))).not.toContain('$');
    expect(perfReport(s)).not.toContain('Cost');
    expect(statsReport(statsByModel(records), 7)).not.toContain('$');
    expect(eventJson(answers(evs)[0])?.usage).not.toHaveProperty('cost_usd');
  });

  it('gives each request its cost in stream-json, a free one a 0', async () => {
    const s = await session();
    router.script = [
      { ...readCall, ...cost(0.0031) },
      { content: 'ok', ...cost(0) },
    ];
    const usages = answers(await run(s)).map((e) => eventJson(e)?.usage as Record<string, unknown>);
    expect(usages.map((u) => u.cost_usd)).toEqual([0.0031, 0]);
    for (const usage of usages) expect(usage).not.toHaveProperty('cost_incomplete');
  });

  it('says in JSON that a cost is not all of it, also when there is none to give', async () => {
    const s = await hosted();
    router.script = [{ ...readCall, ...cost(0.0031) }, { content: 'ok' }];
    const evs = await run(s);
    const usages = answers(evs).map((e) => eventJson(e)?.usage as Record<string, unknown>);
    expect(usages[0]).not.toHaveProperty('cost_incomplete');
    expect(usages[1]).toMatchObject({ cost_incomplete: true });
    expect(usages[1]).not.toHaveProperty('cost_usd');
    for (const format of ['json', 'stream-json'] as const)
      expect(await headlessUsage(s, evs, format)).toMatchObject({ cost_usd: 0.0031, cost_incomplete: true });
    const silent = await headlessUsage(s, evs.slice(evs.indexOf(answers(evs)[1])));
    expect(silent).toMatchObject({ cost_incomplete: true });
    expect(silent).not.toHaveProperty('cost_usd');
  });

  it('gives what belongs to no reply a line of its own in stream-json', async () => {
    const s = await session();
    router.script = [onlyThought(0.03), { content: 'hello', ...cost(0.01) }];
    const lines = (await run(s)).map(eventJson).filter((j) => j?.type === 'spent');
    expect(lines).toEqual([{ type: 'spent', on: 'dropped', cost_usd: 0.03 }]);
  });
});

describe('costs in telemetry', () => {
  const rec = (over: Partial<TelemetryRecord> = {}) =>
    ({
      session: 's',
      stepType: 'user',
      backend: 'openai',
      model: 'openrouter/m',
      promptTokens: 10,
      cachedTokens: 0,
      cachedEstimated: false,
      evaluatedTokens: 10,
      prefillMs: 1,
      decodeTokens: 10,
      decodeMs: 100,
      reasoningTokens: 0,
      wallMs: 100,
      parseFailures: 0,
      recoveredCalls: 0,
      ...over,
    }) as TelemetryRecord;

  it('shows no cost line for a model whose records hold none (from before quail kept it)', () => {
    const [m] = statsByModel([rec(), rec()]);
    expect(m).not.toHaveProperty('costUsd');
    expect(statsReport([m], 7)).not.toContain('cost');
  });

  it('says "at least" for a model some of whose records hold none', () => {
    const text = statsReport(statsByModel([rec(), rec({ costUsd: 0.5 }), rec({ costUsd: 0.25 })]), 7);
    expect(text).toContain('\n  cost    at least $0.75\n');
  });

  it("keeps one model's cost out of another's", () => {
    const text = statsReport(statsByModel([rec({ costUsd: 0.5 }), rec({ model: 'local/m' })]), 7);
    expect(text).toContain('\n  cost    $0.50\n');
    expect(text.match(/\$/g)).toHaveLength(1);
  });

  const side = (over: Partial<SideRecord> = {}): SideRecord => ({
    v: 1,
    ts: '2026-12-26T10:00:00.000Z',
    session: 'another',
    turn: 1,
    side: 'search_decision',
    backend: 'openai',
    model: 'openrouter/m',
    costUsd: 0.25,
    ...over,
  });

  it("counts a request beside the replies in its model's cost, and in nothing else", () => {
    const replies = [rec({ costUsd: 0.5, cachedTokens: 9 }), rec({ costUsd: 0.5, stepType: 'tool' })];
    const [without] = statsByModel(replies);
    const [both] = statsByModel([side(), ...replies, side({ side: 'memory' })]);
    expect(both).toEqual({ ...without, costUsd: 1.5 });
    expect(statsByModel([...replies, side({ costUsd: undefined, costUnknown: true })])[0]).toEqual({
      ...without,
      costUnknown: true,
    });
  });

  it('gives a model that wrote no replies its cost alone, and says when nobody reported that', () => {
    const pictures = side({ model: 'openrouter/draws', side: 'pictures' });
    const models = statsByModel([pictures, rec({ costUsd: 0.5 })]);
    expect(models.map((m) => [m.model, m.requests, m.costUsd])).toEqual([
      ['openrouter/m', 1, 0.5],
      ['openrouter/draws', 0, 0.25],
    ]);
    expect(statsReport(models, 7).split('\n\n')[1]).toBe('openrouter/draws · no replies\n  cost    $0.25');
    const unsaid = statsByModel([{ ...pictures, costUsd: undefined, costUnknown: true }]);
    expect(statsReport(unsaid, 7)).toBe('openrouter/draws · no replies\n  cost    not reported');
  });

  it('totals a session, where a local request adds nothing and a hosted one that said nothing makes it "at least"', () => {
    const p = new SessionPerf();
    p.add(rec({ costUsd: 0.5 }));
    p.add(rec({ model: 'local/m' }));
    expect(costText(p.cost)).toBe('$0.50');
    p.add(rec({ costUnknown: true }));
    expect(costText(p.cost)).toBe('at least $0.50');
  });
});
