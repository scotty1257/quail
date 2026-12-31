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
import {
  BOUND,
  CLAUDE,
  call,
  carriedBy,
  GPT,
  run,
  type Sent,
  type SessionOptions,
  sessionOn,
  thought,
  told,
  words,
} from './reasoning-session';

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
const session = (o: SessionOptions = {}) => sessionOn({ router }, { patch: { context: { default: WINDOW } }, ...o });

const CHARS_PER_TOKEN = 5;
/** Reasoning of `tokens` in a signature, which holds it as base64. */
const heavy = (tokens: number) => randomBytes(tokens * CHARS_PER_TOKEN).toString('base64');
/** What the server counts for a request, with this `share` of the reasoning in it. */
const sizeOf = (body: object, share = 1) => {
  const { messages, tools } = body as { messages: Sent[]; tools: unknown };
  const signed = messages.flatMap((m) => m.reasoning_details ?? []).reduce((n, d) => n + d.signature!.length, 0);
  return Math.round((JSON.stringify([messages, tools]).length - signed * (1 - 0.75 * share)) / CHARS_PER_TOKEN);
};
const SUMMARY = JSON.stringify({ task: 't', progress: 'p' });

/** Every reply reasons for about `tokens`, and the server counts what it is sent, with this `share` of the reasoning. */
function reasonsFor(tokens: number, content = () => words(150), share = 1) {
  router.responder = (body) => {
    const usage = { prompt_tokens: sizeOf(body, share), completion_tokens: Math.round(tokens * share) + 300 };
    if (body.response_format) return { content: SUMMARY, usage };
    return { ...thought('x', { content: content(), usage }, heavy(tokens)) };
  };
}
/** Text that the server counts as about `tokens`. */
const text = (tokens: number) => words(tokens).slice(0, tokens * CHARS_PER_TOKEN);
/** The refusal of a request that is longer than `window`. */
const tooLong = (body: object, window: number): Reply | undefined =>
  sizeOf(body) > window
    ? { error: { status: 400, message: `prompt is too long: ${sizeOf(body)} tokens > ${window} maximum` } }
    : undefined;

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
    // Work mode's instructions name the day.
    reasonsFor(4000);
    const s = await session({ mode: 'work' });
    await talk(s, 6);
    const same = await session({ mode: 'work', saved: s.savedId });
    expect(same.lastPromptTokens / s.lastPromptTokens).toBeCloseTo(1, 1);
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 24 * 3600 * 1000 });
    try {
      const later = await session({ mode: 'work', saved: s.savedId });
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

describe('reasoning that stayed out of one request only', () => {
  it('counts again in the next, and is not taken for what the server refused', async () => {
    reasonsFor(4000);
    const s = await session();
    s.think = true;
    await talk(s, 5);
    const answer = router.responder!;
    router.responder = (b) => (b.reasoning ? { error: { status: 400, message: 'thinking: bad tag' } } : answer(b));
    await talk(s, 1, 'in trouble');
    expect(carriedBy(router).at(-1)).toEqual([]);
    router.responder = answer;
    const count = s.lastPromptTokens;
    router.requests = [];
    await talk(s, 1, 'after it');
    expect(carriedBy(router)[0]).toHaveLength(6);
    // Without the reasoning it would be a third of that.
    expect(count / sizeOf(router.requests[0])).toBeGreaterThan(0.85);
    expect(count).toBeLessThan(sizeOf(router.requests[0]));
  });
});

describe('a server that counts little of the reasoning', () => {
  /** What the words of the conversation take without any of it, as the server counts. */
  const inWords = (s: Session) =>
    sizeOf({
      messages: [
        (router.requests.at(-1)!.messages as Sent[])[0],
        ...s.conversation.view.messages.map(({ role, content }) => ({ role, content })),
      ],
      tools: router.requests.at(-1)!.tools,
    });
  const drop: Record<string, (s: Session) => unknown> = {
    'a switch of model': (s) => {
      s.model = GPT;
    },
    'a change of what came before': (s) => {
      const [first, ...rest] = s.conversation.view.messages;
      s.conversation.apply({ kind: 'rewrite', map: () => [{ ...first, content: `${first.content}!` }, ...rest] });
    },
  };

  it.each([
    [0, 'a switch of model'],
    [0, 'a change of what came before'],
    [0.25, 'a switch of model'],
    [0.25, 'a change of what came before'],
  ])('leaves the count at what the words take: %d of it, after %s', async (share, change) => {
    const s = await session();
    reasonsFor(4000, () => words(1500), share);
    await talk(s, 7);
    const before = s.lastPromptTokens;
    drop[change](s);
    expect(s.lastPromptTokens).toBeLessThanOrEqual(before);
    // Not all of it: the size of a token is learned from the same counts.
    expect(s.lastPromptTokens / inWords(s)).toBeGreaterThan(0.6);
  });

  it('leaves the count at that in a conversation opened again as well, when none of it goes back', async () => {
    const s = await session({ mode: 'chat' });
    reasonsFor(4000, () => words(1500), 0);
    await talk(s, 7);
    const same = await session({ mode: 'chat', saved: s.savedId });
    expect(same.lastPromptTokens / s.lastPromptTokens).toBeCloseTo(1, 1);
    const elsewhere = await session({ mode: 'chat', model: GPT, saved: s.savedId });
    expect(elsewhere.lastPromptTokens / inWords(s)).toBeGreaterThan(0.8);
  });

  it.each([0, 0.25])(
    'is not taken for more than it was before the save, for all its symbols: %d of it',
    async (share) => {
      const s = await session({ mode: 'chat' });
      // Quail takes a token of code for fewer characters than this server does.
      const code = () => 'if (a[i] != b[j]) { x += f(y, z); }\n'.repeat(200);
      reasonsFor(2000, code, share);
      await talk(s, 6);
      const before = s.lastPromptTokens;
      const elsewhere = await session({ mode: 'chat', model: GPT, saved: s.savedId });
      expect(elsewhere.lastPromptTokens / before).toBeLessThan(1.05);
      expect(elsewhere.lastPromptTokens / inWords(s)).toBeGreaterThan(0.8);
    },
  );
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
    expect(Math.max(...router.requests.map((r) => sizeOf(r)))).toBeLessThan(WINDOW);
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
    expect(said).toEqual(['Context nearly full — left out what the model reasoned so far']);
    expect(s.conversation.view.messages).toHaveLength(count + 10);
    expect(Math.max(...router.requests.map((r) => sizeOf(r)))).toBeLessThan(WINDOW);
    expect(carriedBy(router).at(-1)!.length).toBeGreaterThan(0);
  });
});

describe('a long turn that begins with a paste too long to take out', () => {
  /** A turn of `count` small calls (14), each after `per` tokens of reasoning, on a server with this window. */
  async function longTurn(o: { window: number; paste: number; per: number; count?: number }) {
    const { count = 14 } = o;
    const s = await session({ patch: { context: { default: o.window } } });
    let calls = 0;
    router.responder = (body) => {
      const no = tooLong(body, o.window);
      if (no) return no;
      const usage = { prompt_tokens: sizeOf(body), completion_tokens: o.per + 30 };
      if (body.response_format) return { content: SUMMARY, usage };
      const more = calls < count ? call('read_file', { path: `${calls++ % 12}.txt` }) : { content: 'ok' };
      return { ...thought('x', { ...more, usage }, heavy(o.per)) };
    };
    const said = await told(s, text(o.paste));
    const requests = router.requests;
    return {
      steps: requests.filter((r) => !r.response_format && !tooLong(r, o.window)).length,
      summaries: requests.filter((r) => r.response_format).length,
      carried: carriedBy(router).map((d) => d.length),
      refused: requests.filter((r) => tooLong(r, o.window)).length,
      without: carriedBy(router)
        .slice(1)
        .filter((d) => !d.length).length,
      left: said.filter((t) => t.includes('left out what the model reasoned')),
      errors: said.filter((t) => t.startsWith('ERROR')),
    };
  }
  const LEFT_OUT = 'Context nearly full — left out what the model reasoned so far';

  it.each([
    ['nearly fills the window', { window: 60_000, paste: 42_000, per: 2000 }, 2],
    ['fills over half of it', { window: 60_000, paste: 33_000, per: 2000 }, 1],
    ['nearly fills a large one', { window: 200_000, paste: 150_000, per: 4000 }, 1],
    ['fills most of a large one', { window: 200_000, paste: 136_000, per: 4000 }, 1],
  ])('makes no summary, and seldom goes without the reasoning: one that %s', async (_, o, times) => {
    const turn = await longTurn(o);
    expect(turn).toMatchObject({ steps: 15, summaries: 0, refused: 0, errors: [] });
    expect(turn.without).toBeLessThanOrEqual(times);
    // Told once, and it can be the step just before that lost its reasoning.
    expect(turn.left).toEqual(turn.without ? [LEFT_OUT] : []);
  });

  it.each([
    [2400, 'keeps it when it is less than 15% of the room', [0, 1, 2, 3]],
    [3000, 'goes without it when it is more', [0, 1, 2, 0]],
  ])('nearly full, with three times %i tokens of reasoning, it %s', async (per, _, carried) => {
    const turn = await longTurn({ window: WINDOW, paste: 42_000, per, count: 3 });
    expect(turn).toMatchObject({ carried, summaries: 0, refused: 0, errors: [] });
  });

  it('gets a summary when the reasoning is a real share of the window, and the rest is well below what is too much', async () => {
    const turn = await longTurn({ window: 60_000, paste: 14_000, per: 3000 });
    expect(turn).toMatchObject({ steps: 15, summaries: 1, without: 1, refused: 0, left: [], errors: [] });
  });

  it('is cut down as often as it is over the window', async () => {
    const turn = await longTurn({ window: 60_000, paste: 44_000, per: 5000 });
    expect(turn).toMatchObject({ steps: 15, summaries: 0, errors: [], left: [LEFT_OUT] });
    expect(turn.without).toBeGreaterThan(2);
  });
});

describe('a refusal of a request as too long', () => {
  it('counts the reasoning in it, so leaving that out is known to be enough', async () => {
    const s = await session();
    reasonsFor(4000, () => words(600));
    await talk(s, 6);
    const { length } = s.conversation.view.messages;
    const answer = router.responder!;
    router.responder = (body) => tooLong(body, 30_000) ?? answer(body);
    router.requests = [];
    const said = await told(s, 'more');
    // The window it found, that it makes room, and what went: nothing after that.
    expect(said).toHaveLength(3);
    expect(said[2]).toContain('left out what the model reasoned');
    expect(router.requests).toHaveLength(2);
    expect(s.conversation.view.messages).toHaveLength(length + 2);
  });
});

describe('the count of a model that has the conversation again', () => {
  it('is without the reasoning it had then, when another model answered since', async () => {
    const s = await session({ patch: { context: { default: WINDOW, [GPT]: 16_000 } } });
    reasonsFor(3000, () => words(300));
    await run(s, text(15_000));
    await talk(s, 4);
    const before = s.lastPromptTokens;
    s.model = GPT;
    await talk(s, 1, 'elsewhere');
    s.model = CLAUDE;
    const count = s.lastPromptTokens;
    expect(count).toBeLessThan(before - 10_000);
    router.requests = [];
    await talk(s, 1, 'back');
    expect(carriedBy(router)[0]).toEqual([]);
    expect(Math.abs(count / sizeOf(router.requests[0]) - 1)).toBeLessThan(0.15);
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

  it.each([
    [7000, 'nothing'],
    [9000, 'compacted'],
  ])('is made for the reasoning alone when that is over 15%% of the room: %i tokens, %s', async (tokens, outcome) => {
    const s = await session();
    reasonsFor(tokens, () => 'ok');
    await run(s, text(11_000));
    expect(await s.compact()).toBe(outcome);
  });
});
