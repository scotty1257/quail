import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { eventJson } from '../src/cli/headless';
import { type Config, DEFAULTS } from '../src/config';
import { contextFigures } from '../src/engine/host';
import type { Backend, ChatRequest, RequestMetrics } from '../src/llm/backend';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { OllamaBackend } from '../src/llm/ollama';
import { OpenAIBackend } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';
import { perfReport } from '../src/telemetry/perf';
import { statusLineInput } from '../src/ui/statusbar';
import { FakeOllama } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/**
 * A server that reports no token counts (#356). They were read as 0, so the context meter stayed at 0% while the
 * conversation grew past the window, and it was never compacted.
 */
const hosted = new FakeOpenAI('openai');
const ollama = new FakeOllama();
beforeAll(() => Promise.all([hosted.start(), ollama.start()]));
afterAll(() => {
  hosted.close();
  ollama.close();
});
beforeEach(() => {
  hosted.reset();
  ollama.reset();
  resetCalibrationCache();
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' } });
});

const remote = (): RemoteModel => ({
  provider: 'fake',
  kind: 'openai',
  id: 'm',
  baseUrl: `${hosted.base}/v1`,
  apiKey: 'k',
  keyHint: 'quail setup fake',
  headers: {},
  body: {},
});

async function metrics(b: Backend, req: ChatRequest): Promise<RequestMetrics> {
  for await (const ev of b.chat(req)) if (ev.type === 'done') return ev.metrics;
  throw new Error('no reply');
}

const words = 'lorem ipsum dolor sit amet '.repeat(400);
const request: ChatRequest = {
  model: 'm',
  messages: [
    { role: 'system', content: 'You are quail.' },
    { role: 'user', content: words },
  ],
  tools: [{ type: 'function', function: { name: 'read_file', description: words } }],
};

describe('a reply without token counts', () => {
  it.each([
    [
      'OpenAI-compatible',
      hosted,
      () => Object.assign(hosted, { reportsUsage: false }),
      () => new OpenAIBackend(remote()),
    ],
    ['Ollama', ollama, () => Object.assign(ollama, { reportsCounts: false }), () => new OllamaBackend(ollama.host)],
  ])('is sized by an estimate on an %s server, and by the count when there is one', async (_, server, mute, make) => {
    const reply = { content: words };
    server.script = [reply, reply];
    const counted = await metrics(make(), request);
    expect(counted).toMatchObject({ decodeTokens: 10 });
    expect([counted.promptEstimated, counted.decodeEstimated]).toEqual([undefined, undefined]);
    mute();
    const estimated = await metrics(make(), request);
    expect([estimated.promptEstimated, estimated.decodeEstimated]).toEqual([true, true]);
    // The fakes count 4 characters a token; the estimate is near that, for the prompt and for the reply.
    expect(estimated.promptTokens / counted.promptTokens).toBeGreaterThan(0.8);
    expect(estimated.promptTokens / counted.promptTokens).toBeLessThan(1.25);
    expect(estimated.decodeTokens / (words.length / 4)).toBeCloseTo(1, 0);
  });
});

describe('a conversation with a provider that reports no usage', () => {
  async function session(model = 'fake/m'): Promise<Session> {
    const { createSession } = await import('../src/modes');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      grounding: 'off',
      checkpoints: false,
      context: { default: 32768 },
      models: { ...DEFAULTS.models, code: model, chat: model, heavy: '', fast: model },
    };
    return createSession({ config, mode: 'chat', cwd: mkdtempSync(join(tmpdir(), 'quail-usage-')), model });
  }
  const run = async (s: Session, input: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };

  it('has its token counts marked as estimates in /perf and in the output for scripts', async () => {
    const counted = await session('fake/counted');
    const usages = async (s: Session) =>
      (await run(s, 'hi')).flatMap((e) => (e.type === 'assistant' ? [eventJson(e)?.usage] : []));
    expect((await usages(counted))[0]).not.toHaveProperty('estimated');
    expect(perfReport(counted)).toMatch(/\| Prompt tokens \| \d/);
    expect(perfReport(counted)).not.toContain('estimate');
    hosted.reportsUsage = false;
    const s = await session();
    expect((await usages(s))[0]).toMatchObject({ estimated: true });
    expect(perfReport(s)).toMatch(/\| Prompt tokens \| ~\d/);
    expect(perfReport(s)).toMatch(/\| Decode \| ~\d+ tokens/);
    expect(perfReport(s)).toMatch(/~ marks an estimate/);
  });

  it('fills the context meter as it grows, and is compacted before it passes the window', async () => {
    Object.assign(hosted, { reportsUsage: false, window: 32768 });
    const summary = { task: 'chat', constraints: [], decisions: [], files: [], progress: 'talked' };
    hosted.responder = (body) => {
      const last = (body as { messages: { content: string }[] }).messages.at(-1)!.content;
      return last.startsWith('[compaction]') ? { content: JSON.stringify(summary) } : undefined;
    };
    const s = await session();
    await run(s, `one ${words}`);
    const first = JSON.parse(statusLineInput(s, 0)).context_used;
    expect(first).toBeGreaterThan(0.1);
    expect(contextFigures(s).contextUsed).toBeGreaterThan(2700);
    await run(s, `two ${words}`);
    expect(JSON.parse(statusLineInput(s, 0)).context_used).toBeGreaterThan(first + 0.08);
    const evs: AgentEvent[] = [];
    for (let i = 0; i < 12; i++) evs.push(...(await run(s, `more ${i} ${words}`)));
    expect(evs.some((e) => e.type === 'compacted')).toBe(true);
    expect(hosted.refused).toBe(0);
    // An estimate says nothing about the server: it must not be learned as this model's token count.
    expect(calibration('fake/m').charsPerToken).toBeUndefined();
  });
});
