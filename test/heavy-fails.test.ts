import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { FakeOpenAI } from './fake-openai';

/**
 * A turn that turned to a heavy model which can't answer (no credit, a bad request, a provider that stays busy) ended
 * with that model's error, though the small model was still working on it (#355).
 */

const HOSTED = 'https://hosted.example';
const fake = new FakeOpenAI('llama');
beforeAll(() => fake.start());
afterAll(() => {
  fake.close();
  setProviders(DEFAULT_PROVIDERS);
});
beforeEach(() => {
  fake.reset();
  setProviders({
    ...DEFAULT_PROVIDERS,
    fake: { baseUrl: `${fake.base}/v1`, apiKey: 'k' },
    hosted: { baseUrl: `${HOSTED}/v1`, apiKey: 'test-key' },
  });
  // The hosted provider's address goes to the fake server on this machine; nothing leaves it.
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return real(url.startsWith(HOSTED) ? fake.base + url.slice(HOSTED.length) : input, init);
  });
});
afterEach(() => vi.unstubAllGlobals());

type Reply = Record<string, unknown>;
/** `count` steps that each fail in their own way; three in a row turn to the heavy model. */
const failures = (from: number, count = 3): Reply[] =>
  Array.from({ length: count }, (_, i) => ({
    tool_calls: [{ function: { name: 'read_file', arguments: { path: `missing${from + i}.txt` } } }],
  }));
const error = (status: number, message: string): Reply => ({ error: { status, message } });
const DONE = { content: 'done' };
const EMPTY = { content: '' };
const LOOP = { content: 'I need to check the file again to be sure about what the function returns. '.repeat(60) };

/** Runs a code-mode turn on fake/small with hosted/heavy; `replies` are given in order, whichever model asks. */
async function turn(replies: Reply[], escalation: 'consult' | 'handover' = 'handover') {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    escalateAfter: 3,
    escalation,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false, stuckNudge: false },
    models: { ...DEFAULTS.models, code: 'fake/small', chat: 'fake/small', heavy: 'hosted/heavy', fast: 'fake/small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-heavy-fails-'));
  const s = createSession({ config, mode: 'code', cwd, model: 'fake/small' });
  s.hostedRetryMs = 1;
  s.auto = true;
  fake.script = [...replies];
  const evs: AgentEvent[] = [];
  let failed: string | undefined;
  try {
    for await (const e of s.run('look around', { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
  } catch (e) {
    failed = (e as Error).message;
  }
  s.close();
  return {
    model: s.model,
    failed,
    last: s.conversation.view.messages.at(-1)?.content,
    notices: evs.flatMap((e) => (e.type === 'notice' ? [e.text] : [])),
    handovers: evs.filter((e) => e.type === 'escalated').length,
    asked: fake.requests.map((r) => r.model),
  };
}

const small = (n: number) => Array.from({ length: n }, () => 'small');
const heavy = (n: number) => Array.from({ length: n }, () => 'heavy');

describe('a handover to a heavy model that fails', { timeout: 20_000 }, () => {
  it.each([
    [400, 'this model needs another prompt format'],
    [402, 'insufficient credits'],
  ])('goes back to the small model, which finishes the turn (%i)', async (status, message) => {
    const t = await turn([...failures(1), error(status, message), DONE]);
    expect(t.failed).toBeUndefined();
    expect(t.asked).toEqual([...small(3), 'heavy', 'small']);
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).toMatch(new RegExp(`^hosted/heavy couldn't answer: .*${message}`));
    expect(t.notices[0]).toMatch(/fake\/small carries on with the turn\.$/);
    expect(t.last).toBe('done');
    expect(t.model).toBe('fake/small');
  });

  it('gives the small model its own tries: what the heavy one was refused, or repeated, is not counted', async () => {
    const bad = { tool_calls: [{ function: { name: 'read_file', arguments: {} } }] };
    const credit = error(402, 'insufficient credits');
    const refused = await turn([...failures(1), bad, bad, credit, bad, { content: 'found it' }]);
    expect(refused.asked).toEqual([...small(3), ...heavy(3), ...small(2)]);
    expect(refused.last).toBe('found it');
    const looped = await turn([...failures(1), LOOP, LOOP, LOOP, DONE]);
    expect(looped.last).toBe('done');
    expect(looped.notices.at(-1)).toBe('The model started repeating itself — retrying without thinking');
  });

  it('goes back once the provider has stayed busy through every retry', async () => {
    const busy = Array.from({ length: 5 }, () => error(429, 'rate limit reached'));
    const t = await turn([...failures(1), ...busy, DONE]);
    expect(t.failed).toBeUndefined();
    expect(t.asked).toEqual([...small(3), ...heavy(5), 'small']);
    expect(t.last).toBe('done');
  });

  it('goes back when its server refuses the conversation as too long, also after room was made (#346)', async () => {
    const full = error(400, 'prompt is too long');
    const t = await turn([...failures(1), full, full, DONE]);
    expect(t.failed).toBeUndefined();
    expect(t.asked).toEqual([...small(3), ...heavy(2), 'small']);
    expect(t.notices.at(-1)).toMatch(
      /^hosted\/heavy couldn't answer: .* the conversation is back as it was\. fake\/small/,
    );
    const sizes = fake.requests.map((r) => (r.messages as unknown[]).length);
    expect(sizes.at(-1)).toBe(sizes[2] + 2); // nothing was taken out for the small model
    expect(t.last).toBe('done');
  });

  it('goes back when it repeats itself twice', async () => {
    const t = await turn([...failures(1), LOOP, LOOP, DONE]);
    expect(t.asked).toEqual([...small(3), ...heavy(2), 'small']);
    expect(t.notices.at(-1)).toBe(
      "hosted/heavy couldn't answer: it started repeating itself again. fake/small carries on with the turn.",
    );
    expect(t.last).toBe('done');
  });

  it('goes back when it sends an empty reply (#474)', async () => {
    const t = await turn([...failures(1), EMPTY, DONE]);
    expect(t.asked).toEqual([...small(3), 'heavy', 'small']);
    expect(t.notices).toEqual([
      "hosted/heavy couldn't answer: it sent an empty reply. fake/small carries on with the turn.",
    ]);
    expect(t.last).toBe('done');
    expect(t.model).toBe('fake/small');
  });

  it('goes back once: a small model that is empty before and after ends the turn', async () => {
    const t = await turn([EMPTY, EMPTY, EMPTY, DONE]);
    expect(t.asked).toEqual(['small', 'heavy', 'small']);
    expect(t.handovers).toBe(1);
    expect(t.notices).toHaveLength(2);
    expect(t.notices[0]).toMatch(/^hosted\/heavy couldn't answer/);
    expect(t.notices[1]).toMatch(/^fake\/small sent an empty reply\./);
  });

  it('goes back later in the turn too, and keeps what it did', async () => {
    const t = await turn([...failures(1), ...failures(4, 1), error(402, 'insufficient credits'), DONE]);
    expect(t.asked).toEqual([...small(3), ...heavy(2), 'small']);
    expect(JSON.stringify(fake.requests.at(-1)?.messages)).toContain('missing4.txt');
    expect(t.last).toBe('done');
  });

  it('is not tried again in the same turn', async () => {
    const t = await turn([...failures(1), error(402, 'insufficient credits'), ...failures(4, 4), DONE]);
    expect(t.handovers).toBe(1);
    expect(t.asked).toEqual([...small(3), 'heavy', ...small(5)]);
  });

  it("ends the turn with the small model's own error when that one fails as well", async () => {
    const t = await turn([...failures(1), error(402, 'insufficient credits'), error(400, 'unknown field: seed')]);
    expect(t.failed).toContain('unknown field: seed');
    expect(t.asked).toEqual([...small(3), 'heavy', 'small']);
  });
});

describe('a consult that fails', { timeout: 20_000 }, () => {
  it.each([400, 402])('does not hand the turn to that model afterwards (%i)', async (status) => {
    const t = await turn([...failures(1), error(status, 'insufficient credits'), ...failures(4, 4), DONE], 'consult');
    expect(t.failed).toBeUndefined();
    expect(t.asked).toEqual([...small(3), 'heavy', ...small(5)]);
    expect(t.handovers).toBe(0);
    expect(t.last).toBe('done');
  });

  it('still hands over later when the provider was only busy', async () => {
    const t = await turn([...failures(1), error(429, 'rate limit reached'), ...failures(4), DONE], 'consult');
    expect(t.asked).toEqual([...small(3), 'heavy', ...small(3), 'heavy']);
    expect(t.handovers).toBe(1);
    expect(t.last).toBe('done');
  });
});
