import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { switchMode } from '../src/interaction/lifecycle';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { forgetThinkMarks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { BOUND, CLAUDE, carriedBy, run, type Sent, sessionOn, thought, told, words } from './reasoning-session';

/** The reasoning that goes back counts in the size of a conversation, and only while it does go back. */

const router = new FakeOpenAI('openai');
beforeAll(async () => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-size-')), 't.db'));
  await router.start();
});
beforeEach(() => {
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-size-data-')));
  resetCalibrationCache();
});
afterAll(() => {
  router.close();
  store.closeDb();
  vi.unstubAllEnvs();
  resetCalibrationCache();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  router.reset();
});

const WINDOW = 60_000;
const session = (o: Parameters<typeof sessionOn>[1] = {}) =>
  sessionOn({ router }, { patch: { context: { default: WINDOW } }, ...o });

const CHARS_PER_TOKEN = 5;
/** Reasoning of `tokens` in a signature, which holds it as base64. */
const heavy = (tokens: number) => randomBytes(tokens * CHARS_PER_TOKEN).toString('base64');
/** What the server counts for a request. */
const sizeOf = (body: object) => {
  const { messages, tools } = body as { messages: Sent[]; tools: unknown };
  const signed = messages.flatMap((m) => m.reasoning_details ?? []).reduce((n, d) => n + d.signature!.length, 0);
  return Math.round((JSON.stringify([messages, tools]).length - signed / 4) / CHARS_PER_TOKEN);
};
const SUMMARY = JSON.stringify({ task: 't', progress: 'p' });

/** Every reply reasons for about `tokens`, and the server counts what it is sent. */
function reasonsFor(tokens: number, content = () => words(150)) {
  router.responder = (body) => {
    const usage = { prompt_tokens: sizeOf(body), completion_tokens: tokens + 300 };
    if (body.response_format) return { content: SUMMARY, usage };
    return { ...thought('x', { content: content(), usage }, heavy(tokens)) };
  };
}

async function talk(s: Session, turns: number, name = 'q') {
  const said: string[] = [];
  for (let i = 0; i < turns; i++) said.push(...(await told(s, `${name} ${i}`)));
  return said;
}

describe('reasoning that no longer goes back', () => {
  it('takes no room after a switch of mode, also when the last message is sent again', async () => {
    reasonsFor(4500);
    const code = await session();
    await talk(code, 8, 'code');
    expect(code.lastPromptTokens).toBeGreaterThan(28_000);
    const chat = switchMode(code, 'chat');
    chat.hostedRetryMs = 1;
    expect(await talk(chat, 7, 'chat')).toEqual([]);
    const { messages } = chat.conversation.view;
    chat.cutTo(
      messages.findLastIndex((m) => m.role === 'user'),
      { resending: true },
    );
    const before = router.requests.length;
    expect(await told(chat, 'chat 6 again')).toEqual([]);
    expect(router.requests).toHaveLength(before + 1);
    expect(chat.conversation.view.messages).toHaveLength(messages.length);
  });

  it('is not counted after a model switch or a refusal', async () => {
    reasonsFor(5000);
    const s = await session();
    await talk(s, 6);
    const whole = s.lastPromptTokens;
    s.model = 'openrouter/openai/gpt-6';
    expect(s.lastPromptTokens).toBeLessThan(whole - 20_000);
    s.model = CLAUDE;
    expect(s.lastPromptTokens).toBe(whole);
    const answer = router.responder!;
    router.responder = (b) => (JSON.stringify(b.messages).includes('reasoning_details') ? { error: BOUND } : answer(b));
    await run(s, 'more');
    expect(s.lastPromptTokens).toBeLessThan(whole - 20_000);
  });

  it('is not counted in a conversation opened again on another day, whose instructions differ', async () => {
    reasonsFor(4000);
    const s = await session({ mode: 'chat' });
    await talk(s, 6);
    const same = await session({ mode: 'chat', saved: s.savedId });
    expect(same.lastPromptTokens / s.lastPromptTokens).toBeCloseTo(1, 1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 24 * 3600 * 1000 });
    try {
      const later = await session({ mode: 'chat', saved: s.savedId });
      expect(later.lastPromptTokens).toBeLessThan(s.lastPromptTokens - 16_000);
      await run(later, 'still there?');
      expect(carriedBy(router).at(-1)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is gone from the count once old tool output is trimmed, which changes what came before it', async () => {
    const s = await session();
    reasonsFor(5000);
    const answer = router.responder!;
    let reads = 0;
    const calls = () => ({ function: { name: 'read_file', arguments: { path: `${reads++}.txt` } } });
    router.responder = (b): Reply | undefined => {
      if (b.response_format) return { content: '{"digests":[]}' };
      const reply = answer(b)!;
      return reads < 3 ? { ...reply, content: '', tool_calls: [calls()] } : reply;
    };
    await run(s, 'look');
    const { messages } = s.conversation.view;
    const long = messages.map((m) => (m.role === 'tool' ? { ...m, content: words(900) } : m));
    s.conversation.apply({ kind: 'rewrite', map: () => long });
    await run(s, 'again');
    const before = s.lastPromptTokens;
    const freed = await s.trimToolOutput(1);
    expect(freed).toBeGreaterThan(1000);
    expect(s.lastPromptTokens).toBeLessThan(before - freed - 4500);
  });
});

describe('reasoning that goes back', () => {
  it('counts before the server has counted it: after a cut, a conversation full of it is made smaller first', async () => {
    reasonsFor(11_000);
    const s = await session();
    await talk(s, 3);
    s.cutTo(s.conversation.view.messages.length);
    expect(s.shouldCompact()).toBe(false); // about two thirds of the window
    reasonsFor(30_000);
    await talk(s, 1);
    s.cutTo(s.conversation.view.messages.length);
    expect(s.shouldCompact()).not.toBe(false);
  });

  it('is taken out when it is what fills the window, though the words around it are few', async () => {
    reasonsFor(4000, () => 'ok');
    const s = await session();
    const said = await talk(s, 14);
    expect(said.filter((text) => text.startsWith('ERROR') || text.startsWith('Context full'))).toEqual([]);
    expect(Math.max(...router.requests.map(sizeOf))).toBeLessThan(WINDOW);
    expect(s.conversation.view.summary).toContain('t');
    // It works on with what it reasoned since.
    expect(carriedBy(router).at(-1)!.length).toBeGreaterThan(0);
  });

  it.each([
    ['signed', thought('plan', { content: 'ok' }), 1500],
    [
      'cut off before its signature',
      { reasoningDetails: [[{ type: 'reasoning.text', text: 'plan', format: 'anthropic-claude-v1' }]], content: 'ok' },
      1100,
    ],
    ['only told in words', { thinking: 'plan', content: 'ok' }, 1100],
  ] as [string, Reply, number][])('stays in the count of a reply when it is %s', async (_, reply, size) => {
    for (const reasoning of [undefined, { replay: { default: 'preserve' as const } }]) {
      const s = await session({ patch: { context: { default: WINDOW }, ...(reasoning ? { reasoning } : {}) } });
      const usage = { prompt_tokens: 1000, completion_tokens: 500 };
      router.script = [{ ...reply, usage: { ...usage, completion_tokens_details: { reasoning_tokens: 400 } } }];
      await run(s, 'hi');
      const goesAsWords = reasoning && 'thinking' in reply;
      expect(s.lastPromptTokens).toBe(goesAsWords ? 1500 : size);
    }
  });

  it('teaches the size of a token by all that the server read', async () => {
    const s = await session();
    reasonsFor(8000);
    const learned = async () => {
      await talk(s, 1);
      return calibration(CLAUDE).charsPerToken!.prose!;
    };
    const { ratio: without } = await learned();
    const { ratio, samples } = await learned();
    expect(samples).toBe(2);
    // Taken for the words alone, the tokens of the second request would hold half as many characters.
    expect(Math.abs(ratio - without)).toBeLessThan(0.2);
  });
});

describe('a window that is nearly full soon after a compaction', () => {
  it('gets room from the reasoning first, and nothing else is taken out', async () => {
    const s = await session();
    reasonsFor(1, () => words(6000));
    await talk(s, 3);
    expect(await s.compact()).toBe('compacted');
    reasonsFor(16_000, () => 'ok');
    const count = s.conversation.view.messages.length;
    const said = await talk(s, 5);
    expect(said).toEqual(['Context nearly full — left out what the model reasoned earlier']);
    expect(s.conversation.view.messages).toHaveLength(count + 10);
    expect(Math.max(...router.requests.map(sizeOf))).toBeLessThan(WINDOW);
    expect(carriedBy(router).at(-1)!.length).toBeGreaterThan(0);
  });
});

describe('a compaction', () => {
  it('keeps as many turns however long their reasoning was, since that goes with the summary', async () => {
    const left: number[] = [];
    for (const tokens of [2000, 1]) {
      const s = await session();
      reasonsFor(tokens, () => words(1500));
      await talk(s, 9);
      expect(s.conversation.view.messages).toHaveLength(18);
      expect(await s.compact()).toBe('compacted');
      left.push(s.conversation.view.messages.length);
    }
    expect(left[0]).toBe(left[1]);
    expect(left[0]).toBeLessThan(18);
  });
});
