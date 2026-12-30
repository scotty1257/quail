import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import type { StoredMessage } from '../src/agent/request';
import { type Fixture, loadFixtures, requestPoints, saveFixture } from '../src/bench/fixture';
import { replayFixture, totalsOf } from '../src/bench/forced';
import { liveTotals, runLive, sessionFixture } from '../src/bench/live';
import { formatCompare, formatResult } from '../src/bench/report';
import { type Config, DEFAULTS } from '../src/config';
import { nodeTest, PKG } from '../src/eval';
import { FakeOllama } from './fake-ollama';

const fake = new FakeOllama();
beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-bench-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  await fake.start();
});
afterAll(() => fake.close());
beforeEach(() => fake.reset());

const fixture: Fixture = {
  version: 1,
  id: 'unit',
  source: 'test',
  mode: 'code',
  system: 'You are a test.',
  holdsMoney: false,
  tools: [
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'read',
        parameters: { type: 'object', properties: { path: { type: 'string' } } },
      },
    },
  ],
  messages: [
    { role: 'user', content: 'read a' },
    {
      role: 'assistant',
      content: '',
      thinking: 'I should read it',
      tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }],
    },
    { role: 'tool', content: 'contents of a '.repeat(50), tool_name: 'read_file' },
    { role: 'assistant', content: 'It says a.' },
    { role: 'user', content: 'thanks' },
    { role: 'assistant', content: 'welcome' },
  ],
};

describe('forced replay', () => {
  it('sends one request per recorded assistant message, each extending the last', async () => {
    const r = await replayFixture(fake.host, fixture, { model: 'small', replayThinking: false });
    expect(requestPoints(fixture)).toEqual([1, 3, 5]);
    expect(fake.requests).toHaveLength(3);
    expect(fake.requests.every((q) => q.options?.num_predict === 1 && q.options?.temperature === 0)).toBe(true);
    expect(r.turns.map((t) => t.kind)).toEqual(['user', 'tool', 'user']);
    expect(r.turns[1].cachedTokens).toBeGreaterThan(0);
    expect(r.prefixMisses).toEqual([]);
    expect(r.turns[1].excess).toBeLessThanOrEqual(1);
    // Reasoning stays out unless asked for.
    expect(fake.requests[1].messages[2].thinking).toBeUndefined();
  });

  it('replays reasoning when asked', async () => {
    await replayFixture(fake.host, fixture, { model: 'small', replayThinking: true });
    expect(fake.requests[1].messages[2].thinking).toBe('I should read it');
  });

  it('totals reuse by turn kind', async () => {
    const r = await replayFixture(fake.host, fixture, { model: 'small', replayThinking: false });
    const t = totalsOf([r]);
    expect(t.requests).toBe(3);
    expect(t.toolReuse).toBeGreaterThan(0.1); // the big tool result is new content
    expect(t.prefixMisses).toBe(0);
    expect(t.reuse).toBeGreaterThan(0);
    expect(
      formatResult({
        version: 1,
        label: 'x',
        createdAt: '',
        machine: { platform: '', arch: '', cpu: '', cores: 1, memGB: 1 },
        backend: 'ollama',
        model: 'small',
        settings: {},
        forced: { fixtures: [r], totals: t },
      }),
    ).toMatch(/forced/);
  });

  it('round-trips fixtures through disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quail-fx-'));
    saveFixture(dir, fixture);
    expect(loadFixtures(dir)).toEqual([fixture]);
  });
});

describe('live mode', () => {
  it('runs a task, checks it, and records it as a fixture with reasoning', async () => {
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
      checks: { ...DEFAULTS.checks, auto: 'off' },
    };
    fake.script = [
      {
        thinking: 'write the fix ',
        tool_calls: [
          { function: { name: 'write_file', arguments: { path: 'a.js', content: 'export const a = 1;\n' } } },
        ],
      },
      { content: 'Done.' },
    ];
    const task = {
      id: 't1',
      suite: 'code' as const,
      prompt: 'make a.js',
      files: {
        'package.json': PKG,
        'a.test.js':
          "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { a } from './a.js';\ntest('a', () => assert.equal(a, 1));\n",
      },
      check: ({ dir }: { dir: string }) => nodeTest(dir),
    };
    const { results, fixtures } = await runLive({ ...config, checks: { ...config.checks, auto: 'off' } }, [task], {
      model: 'small',
      configure: (c) => ({ ...c, checks: { ...c.checks, auto: 'off' } }),
    });
    expect(results[0]).toMatchObject({ task: 't1', pass: true, requests: 2 });
    expect(results[0].cachedTokens).toBeGreaterThan(0);
    expect(fixtures[0].messages.find((m) => m.role === 'assistant')?.thinking).toBe('write the fix ');
    expect(fixtures[0].tools.some((t) => t.function.name === 'write_file')).toBe(true);
    const totals = liveTotals(results);
    expect(totals).toMatchObject({ pass: 1, total: 1 });
    const res = {
      version: 1 as const,
      label: 'a',
      createdAt: '',
      machine: { platform: '', arch: '', cpu: '', cores: 1, memGB: 1 },
      backend: 'ollama',
      model: 'small',
      settings: {},
      live: { tasks: results, totals },
    };
    expect(formatCompare(res, { ...res, label: 'b' })).toMatch(/live success/);
  });
});

describe('prefix verification (rendering backends)', () => {
  it('passes when every request extends the last, and pinpoints a template that re-renders history', async () => {
    const { verifyFixture } = await import('../src/bench/verify');
    const { FakeOpenAI } = await import('./fake-openai');
    const { LlamaServerBackend } = await import('../src/llm/llamaserver');
    const f = await new FakeOpenAI('llama').start();
    try {
      const b = new LlamaServerBackend({
        provider: 'l',
        kind: 'llama-server',
        id: 'm',
        baseUrl: `${f.base}/v1`,
        apiKey: undefined,
        keyHint: '',
        headers: {},
        body: {},
      });
      const good = await verifyFixture(b, fixture, { model: 'm', replayThinking: true });
      expect(good).toHaveLength(2);
      expect(good.every((r) => r.ok)).toBe(true);
      expect(good[0].commonTokens).toBeGreaterThan(0);

      // A Qwen3-style template: reasoning is rendered only after the last user message.
      const qwen3 = {
        ...b,
        name: 'qwen3-like',
        caps: b.caps,
        chat: b.chat.bind(b),
        renderPrompt: (req: Parameters<NonNullable<typeof b.renderPrompt>>[0]) => {
          const lastUser = req.messages.map((m) => m.role).lastIndexOf('user');
          return b.renderPrompt({
            ...req,
            messages: req.messages.map((m, i) => (i < lastUser ? { ...m, thinking: undefined } : m)),
          });
        },
      };
      const bad = await verifyFixture(qwen3, fixture, { model: 'm', replayThinking: true });
      const miss = bad.find((r) => !r.ok)!;
      expect(miss).toMatchObject({ from: 3, to: 5 });
      expect(miss.divergence!.was).toMatch(/^<think>I should read it/);
    } finally {
      f.close();
    }
  });
});

describe('a fixture made from a live session', () => {
  it('holds messages as a request sends them: no time, which Ollama would be sent whole', () => {
    const session = {
      conversation: Conversation.load({
        messages: [
          { role: 'user', content: 'what is here?', at: 1797170700000 } as StoredMessage,
          { role: 'assistant', content: 'empty', thinking: 'look ', at: 1797170701000 } as StoredMessage,
        ],
      }),
      system: () => ({ role: 'system', content: 'You are quail.' }),
      visibleTools: () => [],
      mode: 'code' as const,
      model: 'small',
    };
    const fixture = sessionFixture(session as never, 'f1', 'live');
    expect(fixture.messages).toEqual([
      { role: 'user', content: 'what is here?' },
      { role: 'assistant', content: 'empty', thinking: 'look ' },
    ]);
    expect(JSON.stringify(fixture)).not.toContain('"at"');
  });
});
