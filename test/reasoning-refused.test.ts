import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import type { Session } from '../src/agent/session';
import { switchMode } from '../src/interaction/lifecycle';
import { calibration, resetCalibrationCache } from '../src/llm/calibration';
import { alwaysThinks, forgetThinkMarks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import * as store from '../src/store/db';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import {
  BOUND,
  CLAUDE,
  carriedBy,
  GPT,
  LOCAL,
  messagesOf,
  read,
  type SessionOptions,
  sessionOn,
  thought,
  told,
  words,
} from './reasoning-session';

/** What a refused request changes: only what a request without it proved to be the trouble. */

const router = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-refused-')), 't.db'));
  vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'quail-refused-data-')));
  resetCalibrationCache();
  await Promise.all([router.start(), llama.start()]);
});
afterAll(() => {
  router.close();
  llama.close();
  store.closeDb();
  vi.unstubAllEnvs();
  resetCalibrationCache();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  router.reset();
  llama.reset();
});

const KIMI = 'openrouter/moonshotai/kimi-k2-thinking';
const carried = () => carriedBy(router);
const thinking = () => router.requests.map((r) => r.reasoning);
const carries = (body: object) => JSON.stringify(body).includes('"reasoning_details"');
const inWords = () => router.requests.filter((r) => JSON.stringify(r.messages).includes('"reasoning_content"')).length;

/** A session that thinks, with two replies that reasoned; the requests for them are forgotten. */
async function begun(o: SessionOptions = {}): Promise<Session> {
  const s = await sessionOn({ router }, o);
  s.think = true;
  router.script = [thought('one', { content: 'a' }), thought('two', { content: 'b' })];
  await told(s, 'first');
  await told(s, 'second');
  router.requests = [];
  return s;
}

const NOT_FOUND = "Item with id 'rs_1' not found. Items are not persisted when `store` is set to false.";
const EXPECTED = 'messages.3.content.0: Expected `thinking` or `redacted_thinking`, but found `text`.';

describe('a trouble that only names thinking', () => {
  it.each([
    [CLAUDE, 400, '`max_tokens` must be greater than `thinking.budget_tokens`.', 1],
    [CLAUDE, 400, '`temperature` may only be set to 1 when thinking is enabled.', 1],
    [CLAUDE, 400, '`temperature` is not supported when extended thinking is enabled.', 1],
    [KIMI, 404, 'No endpoints found for moonshotai/kimi-k2-thinking.', 0],
    [KIMI, 402, 'Insufficient credits to run moonshotai/kimi-k2-thinking. Add more.', 0],
    [KIMI, 408, 'moonshotai/kimi-k2-thinking timed out upstream.', 0],
    [KIMI, 400, 'This parameter is not supported by moonshotai/kimi-k2-thinking.', 0],
    [CLAUDE, 402, 'Thinking is not supported without credits.', 0],
    [CLAUDE, 403, 'Thinking is not supported for this key.', 0],
    [CLAUDE, 429, 'Thinking is not supported at this rate.', 0],
    [CLAUDE, 503, 'Thinking is not supported right now.', 0],
  ])('leaves thinking on and the reasoning kept once it has passed: %s %i %s', async (...trouble) => {
    const [model, status, message, triedWithout] = trouble;
    const s = await begun({ model });
    router.responder = () => ({ error: { status, message } });
    expect((await told(s, 'third')).at(-1)).toMatch(/^ERROR /);
    const failed = router.requests.length;
    const asked = Array.from({ length: failed }, (_, i) => (i < failed - triedWithout ? { enabled: true } : undefined));
    expect(thinking()).toEqual(asked);
    // Only a 400 may be about the reasoning, so only then is it tried without.
    expect(
      carried()
        .slice(0, failed)
        .some((d) => !d.length),
    ).toBe(status === 400);
    router.responder = undefined;
    router.script = [{ content: 'c' }];
    await told(s, 'fourth');
    expect(carried().at(-1)).toEqual(['one', 'two']);
    expect(thinking().at(-1)).toEqual({ enabled: true });
  });

  it('does not turn thinking off in a new conversation either', async () => {
    const s = await sessionOn({ router }, { model: KIMI });
    s.think = true;
    router.script = [{ error: { status: 404, message: 'No endpoints found for moonshotai/kimi-k2-thinking.' } }];
    await told(s, 'hi');
    await told(s, 'hi again');
    expect(thinking()).toEqual([{ enabled: true }, { enabled: true }]);
  });

  it.each([
    ['a', 400, 'Thinking is not supported for this model.'],
    ['b', 400, 'openrouter/meta/llama-5-b does not support reasoning.'],
    ['c', 400, "Unsupported parameter: 'reasoning.effort' is not supported with this model."],
    ['d', 422, 'reasoning: Extra inputs are not permitted'],
    ['e', 400, 'Unrecognized request argument supplied: thinking'],
  ])(
    'is not one that says the model cannot think: that one is asked without, from then on: %s %i %s',
    async (...no) => {
      const [name, status, message] = no;
      const s = await sessionOn({ router }, { model: `openrouter/meta/llama-5-${name}` });
      s.think = true;
      router.responder = (b) => (b.reasoning ? { error: { status, message } } : { content: 'ok' });
      expect(await told(s, 'hi')).toEqual([]);
      expect(await told(s, 'hi again')).toEqual([]);
      expect(thinking()).toEqual([{ enabled: true }, undefined, undefined]);
    },
  );

  it('is not marked when the request without thinking fails too', async () => {
    const model = 'openrouter/meta/llama-5-large';
    const s = await sessionOn({ router }, { model });
    s.think = true;
    const error = { status: 400, message: 'Thinking is not supported for this model.' };
    router.script = [{ error }, { error }, { content: 'ok' }];
    expect((await told(s, 'hi')).at(-1)).toMatch(/^ERROR /);
    await told(s, 'hi again');
    expect(thinking()).toEqual([{ enabled: true }, undefined, { enabled: true }]);
  });

  it('is asked without Off when it must reason, and the reasoning goes along', async () => {
    const s = await begun();
    s.think = false;
    const message = 'thinking.type.disabled is not supported for this model.';
    router.responder = (b) =>
      JSON.stringify(b.reasoning)?.includes('false') ? { error: { status: 400, message } } : undefined;
    router.script = [{ content: 'c' }];
    expect(await told(s, 'third')).toEqual([]);
    expect(carried()).toEqual([
      ['one', 'two'],
      ['one', 'two'],
    ]);
    expect(alwaysThinks(CLAUDE)).toBe(true);
  });
});

describe('a trouble with thinking in words quail does not know', () => {
  const MISSING = 'thinking is enabled but reasoning_content is missing in assistant tool call message at index 3';
  const ONLY_THINKS = 'Budget 0 is invalid. This model only works in thinking mode.';
  const on = { enabled: true };
  const off = { enabled: false };
  const asks = (b: Record<string, unknown>, for_: object) => JSON.stringify(b.reasoning) === JSON.stringify(for_);
  /** Refuses to think while a tool call in the request lacks its reasoning, as Moonshot does. */
  const wantsReasoning = (b: Record<string, unknown>): Reply | undefined =>
    asks(b, on) && messagesOf(b).some((m) => 'tool_calls' in m && !m.reasoning_details)
      ? { error: { status: 400, message: MISSING } }
      : undefined;

  /** A conversation with a tool call that has lost its reasoning, on a server that wants it. */
  async function lost(cause: 'mode' | 'text') {
    let s = await sessionOn({ router });
    s.think = true;
    router.responder = wantsReasoning;
    router.script = [thought('one', read()), thought('two', { content: 'a' })];
    expect(await told(s, 'first')).toEqual([]);
    if (cause === 'mode') s = switchMode(s, 'chat');
    else {
      const changed = s.conversation.view.messages.map((m) => (m.role === 'user' ? { ...m, content: 'new' } : m));
      s.conversation.apply({ kind: 'rewrite', map: () => changed });
    }
    s.hostedRetryMs = 1;
    s.think = true;
    router.requests = [];
    return s;
  }

  it.each(['mode', 'text'] as const)('takes the field out of that request only: a change of %s', async (cause) => {
    const s = await lost(cause);
    router.script = [{ content: 'b' }, { content: 'c' }];
    for (const text of ['second', 'third']) expect(await told(s, text)).toEqual([]);
    expect(thinking()).toEqual([on, undefined, on, undefined]);
  });

  it('keeps the reasoning when it was the field that had to go', async () => {
    const s = await lost('mode');
    router.script = [thought('three', { content: 'b' }), { content: 'c' }];
    for (const text of ['second', 'third']) expect(await told(s, text)).toEqual([]);
    expect(thinking()).toEqual([on, undefined, on, on, undefined]);
    expect(carried()).toEqual([[], [], ['three'], [], []]);
    router.responder = undefined;
    await told(s, 'fourth');
    expect(carried().at(-1)).toEqual(['three']);
  });

  it.each([
    ['its own words', { error: { status: 400, message: ONLY_THINKS } }],
    ['words of OpenRouter around them', { error: { ...BOUND, metadata: { raw: ONLY_THINKS } } }],
    ['the stream', { streamErrorValue: { code: 400, message: ONLY_THINKS } }],
  ] as [string, Reply][])('is asked without Off when it must think, and says so in %s', async (_, no) => {
    const s = await sessionOn({ router });
    s.think = false;
    router.responder = (b) => (asks(b, off) ? no : { content: 'ok' });
    for (const text of ['first', 'second']) expect(await told(s, text)).toEqual([]);
    expect(thinking()).toEqual([off, undefined, off, undefined]);
    expect(alwaysThinks(CLAUDE)).toBe(false);
  });

  it.each([
    'You reached your quota of thinking tokens.',
    'The rate limit for reasoning models was exceeded.',
    'The request with its thinking blocks is too long.',
    'Input with thinking exceeds the context window.',
  ])('is not one of size or rate: %s', async (message) => {
    const s = await sessionOn({ router });
    s.think = true;
    router.responder = () => ({ error: { status: 400, message } });
    await told(s, 'hi');
    expect(thinking()).not.toContain(undefined);
  });

  it('gets a local model no other request than before', async () => {
    const s = await sessionOn({ router, llama }, { model: LOCAL });
    s.think = true;
    const message = 'Assistant response prefill is incompatible with enable_thinking.';
    llama.responder = () => ({ error: { status: 400, message } });
    expect((await told(s, 'hi')).at(-1)).toContain(message);
    expect(llama.requests).toHaveLength(1);
  });
});

describe('a refusal of the reasoning that reads like one of thinking', () => {
  // These are fields of a reply that came back, and not of what the request asks for.
  const signature = 'messages.1.content.0.thinking.signature: this field is required';
  const extra = 'messages.2.reasoning_details: Extra inputs are not permitted';

  it.each([
    ['on', true, 400, signature],
    ['off', false, 400, signature],
    ['on', true, 422, extra],
  ])('takes the reasoning out and leaves thinking as it was, %s', async (_, think, status, message) => {
    const asked = [{ enabled: think }, undefined, undefined, { enabled: think }];
    const s = await begun();
    s.think = think;
    router.responder = (b) => (carries(b) ? { error: { status, message } } : { content: 'c' });
    expect(await told(s, 'third')).toEqual([]);
    expect(await told(s, 'fourth')).toEqual([]);
    expect(carried()).toEqual([['one', 'two'], ['one', 'two'], [], []]);
    expect(thinking()).toEqual(asked);
    expect(alwaysThinks(CLAUDE)).toBe(false);
  });
});

describe('a refusal in words quail does not know', () => {
  it.each([
    ['at once', { error: { status: 400, message: NOT_FOUND } }],
    ['at once, about thinking', { error: { status: 400, message: EXPECTED } }],
    ['at once, as a 422', { error: { status: 422, message: 'messages.3.reasoning_details: invalid' } }],
    ['in the stream', { streamErrorValue: { code: 400, message: EXPECTED } }],
    ['in the stream, passed on', { streamErrorValue: { ...BOUND, code: 400 } }],
    ['in the stream, without a code', { streamErrorValue: { message: BOUND.message, metadata: BOUND.metadata } }],
    ['in the stream, without a code, about thinking', { streamErrorValue: { message: EXPECTED } }],
    ['in the stream, as a thought', { streamErrorValue: { code: null, message: 'Corrupted thought signature.' } }],
    [
      'in the stream, with a code in words',
      { streamErrorValue: { code: 'invalid_request_error', message: NOT_FOUND } },
    ],
    ['in the stream, with a type', { streamErrorValue: { type: 'invalid_request_error', message: NOT_FOUND } }],
    ['in the stream, as Google says it', { streamErrorValue: { status: 'INVALID_ARGUMENT', message: NOT_FOUND } }],
  ] as [string, Reply][])('is tried once without the reasoning, which is then never sent again: %s', async (_, no) => {
    const s = await begun();
    router.responder = (b) => (carries(b) ? no : undefined);
    router.script = [thought('three', { content: 'c' })];
    expect(await told(s, 'third')).toEqual([]);
    router.responder = undefined;
    router.script = [{ content: 'd' }];
    await told(s, 'fourth');
    expect(carried()).toEqual([['one', 'two'], [], ['three']]);
    router.script = [{ content: 'e' }];
    await told(await sessionOn({ router }, { saved: s.savedId }), 'fifth');
    expect(carried().at(-1)).toEqual(['three']);
  });

  it('does not stop a summary', async () => {
    const s = await sessionOn({ router }, { patch: { context: { default: 40_000 } } });
    for (const w of ['a', 'b', 'c']) {
      router.script = [thought(w, { content: words(5000, w) })];
      await told(s, w);
    }
    router.responder = (b) =>
      carries(b) ? { streamErrorValue: { code: 400, message: EXPECTED } } : { content: '{"task":"t","progress":"p"}' };
    expect(await s.compact()).toBe('compacted');
  });

  it.each([401, 402, 403, 408, 429, 500, 502])('is no refusal of the reasoning as a %i', async (status) => {
    for (const no of [{ error: { ...BOUND, status } }, { streamErrorValue: { code: status, message: NOT_FOUND } }]) {
      const s = await begun();
      router.responder = () => no;
      await told(s, 'third');
      expect(carried().every((d) => d.length === 2)).toBe(true);
      expect(kept(s)).toBe(2);
      router.reset();
    }
  });

  it.each([
    { code: 'server_error', message: 'Provider disconnected' },
    { message: 'The reasoning model is overloaded.' },
    { type: 'api_error', message: 'Thinking timed out. Try again.' },
  ])('is no refusal of the reasoning when it may pass, in the stream and without a code: %j', async (error) => {
    const s = await begun();
    router.script = [{ streamErrorValue: error }, { streamErrorValue: error }, { content: 'c' }];
    await told(s, 'third');
    expect(carried()).toEqual(Array.from({ length: 3 }, () => ['one', 'two']));
  });

  it.each([
    [400, 1],
    [502, 2],
  ])('is none after reasoning that nobody could read: a %i ends that reply', async (code, asked) => {
    const s = await begun();
    const hidden = [[{ type: 'reasoning.encrypted', data: 'AAAA' }]];
    router.responder = () => ({ reasoningDetails: hidden, streamErrorValue: { code, message: 'Upstream failed.' } });
    expect((await told(s, 'third')).at(-1)).toContain('Upstream failed.');
    // Each of these may be paid for, so it is asked no more often than after an answer that broke off.
    expect(carried()).toEqual(Array.from({ length: asked }, () => ['one', 'two']));
    expect(kept(s)).toBe(2);
  });

  it('is no refusal when the conversation is too long', async () => {
    const s = await begun();
    const message = 'prompt is too long: 210000 tokens > 200000 maximum';
    router.script = [{ error: { status: 400, message } }, { content: 'c' }];
    await told(s, 'third');
    expect(kept(s)).toBe(2);
  });

  it.each([429, 500, 400])('forgets nothing when the request without it gets a %i', async (status) => {
    const s = await begun();
    router.script = [{ error: BOUND }, { error: { status, message: 'later' } }];
    router.responder = () => (router.script.length ? undefined : { content: 'c' });
    await told(s, 'third');
    expect(kept(s)).toBe(2);
    expect(carried().slice(0, 2)).toEqual([['one', 'two'], []]);
    await told(s, 'fourth');
    expect(carried().at(-1)).toEqual(['one', 'two']);
  });
});

describe('a request that fails without the reasoning too', () => {
  const TOO_BIG = 'image exceeds 5 MB maximum';
  const failsWith = async (second: Reply) => {
    const s = await begun();
    router.responder = (b) => (carries(b) ? { error: { status: 400, message: TOO_BIG } } : second);
    return { s, said: (await told(s, 'third')).at(-1) };
  };

  it.each([
    ['as it is', { error: { status: 400, message: 'reasoning_content is missing at index 3' } }],
    ['in the stream', { streamErrorValue: { code: 400, message: 'reasoning_content is missing at index 3' } }],
  ])('ends with the first error, which is about what the owner asked: %s', async (_, second) => {
    const { s, said } = await failsWith(second);
    expect(said).toContain(TOO_BIG);
    expect(said).not.toContain('reasoning_content');
    expect(kept(s)).toBe(2);
  });

  it.each([401, 402, 404])('ends with the second when that is another trouble: %i', async (status) => {
    expect((await failsWith({ error: { status, message: 'Something else.' } })).said).toContain('Something else.');
  });

  it('forgets nothing while the server only says that it is alive', async () => {
    const s = await begun();
    const later = { keepAlive: { count: 1, everyMs: 1 }, streamErrorValue: { code: 402, message: 'No credits.' } };
    router.script = [{ error: BOUND }, later];
    expect((await told(s, 'third')).at(-1)).toContain('No credits.');
    expect(carried()).toEqual([['one', 'two'], []]);
    expect(kept(s)).toBe(2);
  });
});

/** The replies whose reasoning is still kept. */
const kept = (s: Session) =>
  s.conversation.view.messages.filter((m) => typeof (m as StoredMessage).ownReasoning === 'object').length;

describe('after a refusal', () => {
  it('the requests are taken for what they were: nothing the server read seems changed', async () => {
    const s = await begun();
    router.script = [{ error: BOUND }, read(), read(), { content: 'c' }];
    await told(s, 'third');
    expect(s.perf.prefixBreaks).toBe(0);
  });

  it('the size of a token is learned from what was sent, in a turn and in a summary', async () => {
    const long = { signature: 'S'.repeat(400_000) };
    for (const ask of ['turn', 'summary'] as const) {
      const model = `openrouter/anthropic/claude-${ask}`;
      const s = await sessionOn({ router }, { model, patch: { context: { default: 400_000 } } });
      router.script = [thought('one', { content: words(60_000) }, long.signature)];
      await told(s, 'first');
      const before = calibration(model).charsPerToken?.prose?.samples ?? 0;
      router.responder = (b) => {
        if (carries(b)) return { error: BOUND };
        const text = (b.messages as { content: string }[]).reduce((n, m) => n + m.content.length, 0);
        return {
          content: '{"task":"t","progress":"p"}',
          usage: { prompt_tokens: Math.round(text / 4), completion_tokens: 9 },
        };
      };
      if (ask === 'turn') await told(s, 'second');
      else expect(await s.compact()).toBe('compacted');
      const learned = calibration(model).charsPerToken!.prose!;
      expect(learned.samples).toBeGreaterThan(before);
      expect(learned.ratio).toBeLessThan(5);
      router.reset();
    }
  });

  it('no words of the reasoning go in its place, with [reasoning] replay = "preserve"', async () => {
    const patch = { reasoning: { replay: { default: 'preserve' as const } }, context: { default: 40_000 } };
    const s = await begun({ patch });
    router.script = [{ error: BOUND }, thought('three', { content: words(5000) }), { content: 'd' }];
    await told(s, 'third');
    await told(s, 'fourth');
    expect(carried()).toEqual([['one', 'two'], [], ['three']]);
    const again = await sessionOn({ router }, { patch, saved: s.savedId });
    router.script = [thought('five', { content: 'e' }), { content: '{"task":"t","progress":"p"}' }, { content: 'f' }];
    await told(again, 'fifth');
    expect(await again.compact()).toBe('compacted');
    expect(again.conversation.view.messages.some((m) => m.thinking)).toBe(true);
    await told(again, 'sixth');
    // Nor to another model, which gets neither.
    again.model = GPT;
    await told(again, 'seventh');
    expect(inWords()).toBe(0);
  });
});

describe('a model that takes no tools after all', () => {
  it('gets no reasoning about the tools it had, and keeps what it reasons without them', async () => {
    const model = 'openrouter/anthropic/claude-toolless';
    const s = await begun({ model });
    const message = 'No endpoints found that support tool use.';
    router.script = [
      { error: { status: 404, message } },
      thought('three', { content: 'c' }),
      thought('four', { content: 'd' }),
      { content: 'e' },
    ];
    for (const text of ['third', 'fourth', 'fifth']) await told(s, text);
    expect(router.requests.map((r) => !!r.tools)).toEqual([true, false, false, false]);
    // The conversation knows the request that "three" answered with its tools, so it isn't kept: where the model takes
    // them after all, it would go back with tools it was written without.
    expect(carried()).toEqual([['one', 'two'], [], [], ['four']]);
    const replies = s.conversation.view.messages.filter((m) => m.role === 'assistant');
    expect(replies[2]).toMatchObject({ content: 'c', ownReasoning: { details: [] } });
    expect(messagesOf(router.requests[3]).filter((m) => m.reasoning_details)).toHaveLength(1);
  });
});
