import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type AgentEvent, decodeCap } from '../src/agent/session';
import { repeatsExactly, Watchdog } from '../src/agent/watchdog';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

/**
 * The decode cap was 8192 tokens, so a long write_file (a 40k-character file is about 10k tokens) was cut off and
 * its arguments thrown away. The cap is now 32768, and what stops a runaway is the loop detector, which now also
 * reads tool-call arguments as they stream in.
 */

const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  await llama.start();
});
afterAll(() => {
  llama.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => llama.reset());

async function session(o: { context?: number } = {}) {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
  };
  config.providers = { ...config.providers, fake: { kind: 'llama-server', baseUrl: `${llama.base}/v1` } };
  if (o.context) config.context = { default: o.context };
  setProviders(config.providers);
  return createSession({ config, mode: 'code', cwd: mkdtempSync(join(tmpdir(), 'quail-caps-')), model: 'fake/m' });
}

async function run(s: Awaited<ReturnType<typeof session>>, input: string) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal: new AbortController().signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}

const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
const chats = () => llama.requests.filter((r) => Array.isArray(r.messages));
const write = (path: string, content: string) => ({
  tool_calls: [{ function: { name: 'write_file', arguments: { path, content } } }],
});

/** Distinct numbered lines of code, `chars` long or a little over. */
function variedCode(chars: number): string {
  let out = '';
  for (let i = 0; out.length < chars; i++) out += `export const value${i} = compute(${i}, 'item-${i}') * ${i % 7};\n`;
  return out;
}

/** `content` streamed as write_file arguments in 4-character deltas (about a token each), as llama-server does. */
function streamArgs(content: string, watch = new Watchdog(0)): Watchdog {
  const args = JSON.stringify({ path: 'x', content });
  for (let i = 0; i < args.length && !watch.tripped; i += 4) watch.progress('', args.slice(i, i + 4));
  watch.stop();
  return watch;
}

const BLOCK = `${'Let me check the file again to make sure the change is right, then write it out and run the tests. '.repeat(2)}\n`;

describe('the loop detector', () => {
  it('sees tool-call arguments', async () => {
    const s = await session();
    llama.script = [{ ...write('loop.txt', BLOCK.repeat(60)), argChunk: 4 }, { content: 'stopped' }];
    const evs = await run(s, 'write loop.txt');
    expect(notices(evs)).toContain('The model started repeating itself — retrying without thinking');
  });

  it('cuts a runaway tool call within about 8,000 characters', () => {
    const watch = streamArgs(BLOCK.repeat(200));
    expect(watch.tripped).toBe('loop');
  });

  it('lets legitimately repetitive files through', () => {
    // Pixel art like web/src/pixel/nest.ts: a grid whose last rows are all see-through.
    const art = Array.from({ length: 40 }, (_, i) =>
      i < 12 ? `  '${'.c'.repeat(12 + i)}${'.'.repeat(24 - i)}',\n` : `  '${'.'.repeat(48)}',\n`,
    );
    // Records sharing long identical fields, like docs/parity/inventory.json.
    const records = JSON.stringify(
      Array.from({ length: 300 }, (_, i) => ({
        id: `config:key${i}`,
        kind: 'config',
        classification: 'not-yet-mapped',
        web: {
          status: 'not-in-browser',
          reason: 'Runs or tunes the local llama-server on the Mac; the cloud engine uses a remote model.',
        },
      })),
      null,
      2,
    );
    // A test table of similar cases.
    const table = Array.from(
      { length: 300 },
      (_, i) => `    ['input-${i}', { ok: true, value: ${i}, tags: ['a', 'b'] }],\n`,
    );
    for (const content of [`export const NEST = [\n${art.join('')}];\n`, records, table.join(''), variedCode(40_000)])
      expect(streamArgs(content).tripped).toBeUndefined();
  });

  it('counts exact repetition, not similarity', () => {
    expect(repeatsExactly('ab'.repeat(5000))).toBe(true);
    expect(repeatsExactly(BLOCK.repeat(100))).toBe(true);
    expect(repeatsExactly(BLOCK.repeat(30))).toBe(false); // under 8,000 characters
    expect(repeatsExactly(variedCode(20_000))).toBe(false);
    // A block longer than a quarter of the run doesn't repeat often enough to count.
    expect(repeatsExactly(variedCode(2_500).repeat(4))).toBe(false);
  });
});

describe('the decode cap', () => {
  it('is 32768 tokens by default', () => {
    expect(DEFAULTS.watchdog.maxTokens).toBe(32768);
  });

  it('lets a long, varied tool call through', async () => {
    const s = await session();
    const content = variedCode(40_000);
    llama.script = [{ ...write('big.ts', content), argChunk: 64, honorMaxTokens: true }, { content: 'done' }];
    const evs = await run(s, 'write big.ts');
    expect(chats()[0].max_tokens).toBe(32768);
    expect(readFileSync(join(s.cwd, 'big.ts'), 'utf8')).toBe(content);
    expect(notices(evs).join('\n')).not.toMatch(/repeating|token limit/);
  });

  it("adds llama-server's reasoning budget for the level sent", () => {
    const limits = { requestSec: 300, maxTokens: 32768 };
    expect(decodeCap(limits, 'local/m', 'low')).toBe(32768 + 1024);
    expect(decodeCap(limits, 'local/m', 'medium')).toBe(32768 + 4096);
    expect(decodeCap(limits, 'local/m', 'high')).toBe(32768);
    expect(decodeCap(limits, 'local/m', 'off')).toBe(32768);
    expect(decodeCap(limits, 'local/m')).toBe(32768);
    expect(decodeCap({ ...limits, maxTokens: 0 }, 'local/m', 'medium')).toBe(0);
    expect(decodeCap(limits, 'openrouter/acme/big', 'medium')).toBe(0);
  });

  it("follows the step's thinking, not the session's", async () => {
    const s = await session();
    s.think = 'low';
    llama.script = [write('a.txt', 'hello\n'), { content: 'done' }];
    await run(s, 'write a.txt');
    const [first, second] = chats();
    // The user's message is thought about; the step after a successful tool call goes without thinking.
    expect(first).toMatchObject({ thinking_budget_tokens: 1024, max_tokens: 32768 + 1024 });
    expect(second).not.toHaveProperty('thinking_budget_tokens');
    expect(second.max_tokens).toBe(32768);
  });

  it('still leaves a quarter of a small window for the reply', async () => {
    const s = await session({ context: 32768 });
    expect(s.contextBudget).toBe(32768 - 8192);
  });

  it('keeps 8192 tokens of a large window for the reply, so compaction starts where it did', async () => {
    const s = await session({ context: 131072 });
    expect(s.contextBudget).toBe(131072 - 8192);
  });
});
