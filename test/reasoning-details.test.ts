import type { Message, Tool } from 'ollama';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { messageTokens } from '../src/agent/compaction';
import { carriedReasoning, withReadReasoning, withReasoningRefused } from '../src/agent/ownreasoning';
import {
  type BuiltRequest,
  buildRequest,
  canonicalMessage,
  type OwnReasoning,
  type StoredMessage,
} from '../src/agent/request';
import type { ChatRequest } from '../src/llm/backend';
import { type ChatOptions, chatStream, forgetThinkMarks, type StreamEvent } from '../src/llm/client';
import { LlamaServerBackend } from '../src/llm/llamaserver';
import { OpenAIBackend, toOpenAIMessages } from '../src/llm/openai';
import { DEFAULT_PROVIDERS, type RemoteModel, setProviders } from '../src/llm/providers';
import {
  detailChars,
  joinDetails,
  type ReasoningDetail,
  readDetails,
  refusesReasoning,
  sendableDetails,
} from '../src/llm/reasoningdetails';
import { estimatePrompt } from '../src/llm/tokens';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/** The reasoning OpenRouter sends with a reply, from its stream to the request that takes it back. */

const CLAUDE = 'anthropic-claude-v1';
const text = (words: string, more: object = {}) => ({ type: 'reasoning.text', text: words, format: CLAUDE, ...more });
const signature = (value: string) => ({ type: 'reasoning.text', signature: value, format: CLAUDE });
const summary = (words: string, more: object = {}) => ({ type: 'reasoning.summary', summary: words, ...more });
const encrypted = (data: string, more: object = {}) => ({ type: 'reasoning.encrypted', data, ...more });

const router = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(() => Promise.all([router.start(), llama.start()]));
afterAll(() => {
  router.close();
  llama.close();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  router.reset();
  llama.reset();
});

/** The entries that streaming `events` leaves, each event a list of pieces. */
function joined(...events: unknown[][]): ReasoningDetail[] {
  const out: ReasoningDetail[] = [];
  for (const pieces of events) joinDetails(out, pieces);
  return out;
}

describe('joining streamed reasoning', () => {
  it('makes one entry of a text in pieces, and signs it with a piece that has only the signature', () => {
    expect(joined([text('Let me ')], [text('look.')], [signature('abc')])).toEqual([
      { type: 'reasoning.text', text: 'Let me look.', format: CLAUDE, signature: 'abc' },
    ]);
  });

  it('starts a new entry after a signed one, also when every piece has the same index', () => {
    const at = { index: 0 };
    expect(
      joined([text('one', at)], [{ ...signature('s1'), ...at }], [text('two', at)], [{ ...signature('s2'), ...at }]),
    ).toEqual([text('one', { ...at, signature: 's1' }), text('two', { ...at, signature: 's2' })]);
  });

  it('keeps an entry with a signature and no words', () => {
    expect(joined([text('', { signature: 's1' })])).toEqual([text('', { signature: 's1' })]);
    expect(joined([text('a', { signature: 's1' })], [signature('s2')])).toHaveLength(2);
  });

  it('takes a format, an id and a signature that come late, and never writes a key without a value', () => {
    const made = joined(
      [{ type: 'reasoning.text', text: 'a', signature: null }],
      [{ type: 'reasoning.text', text: 'b', id: 'r1', format: CLAUDE, signature: 's' }],
    );
    expect(made).toEqual([{ type: 'reasoning.text', text: 'ab', id: 'r1', format: CLAUDE, signature: 's' }]);
    for (const entry of joined([text('a')], [text('b')])) expect(Object.values(entry)).not.toContain(undefined);
  });

  it('joins neighbouring summaries and never encrypted entries', () => {
    const pieces = [[summary('Read ')], [summary('it.')], [encrypted('AA')], [encrypted('BB')], [summary('Then')]];
    expect(joined(...pieces)).toEqual([summary('Read it.'), encrypted('AA'), encrypted('BB'), summary('Then')]);
  });

  it('keeps an entry of a kind it does not know as it is', () => {
    const odd = { type: 'reasoning.next', parts: [1, { a: null }] };
    expect(joined([odd], [odd], [text('a')])).toEqual([odd, odd, text('a')]);
  });
});

describe('reading a list of entries', () => {
  it('takes what OpenRouter sends, nulls included, and an empty list, which some models want back', () => {
    const list = [text('a', { id: null, index: 0, signature: null }), encrypted('AA', { id: 'e1' }), { type: 'new' }];
    expect(readDetails(list)).toEqual(list);
    expect(readDetails([])).toEqual([]);
  });

  it.each([
    ['no list', { 0: text('a') }],
    ['an entry that is no object', [text('a'), 'b']],
    ['an entry without a type', [{ text: 'a' }]],
    ['a text that is a number', [text(1 as never)]],
    ['a text entry with nothing in it', [{ type: 'reasoning.text' }]],
    ['a signature that is an object', [text('a', { signature: {} })]],
    ['a summary without its words', [{ type: 'reasoning.summary' }]],
    ['encrypted reasoning without its data', [{ type: 'reasoning.encrypted', data: null }]],
    ['a place that is no number', [text('a', { index: '0' })]],
  ])('refuses all of %s', (_, value) => expect(readDetails(value)).toBeUndefined());
});

describe('what a server takes back', () => {
  it("leaves out Claude's text without its signature, and any of Gemini's", () => {
    const gemini = { format: 'google-gemini-v1' };
    const cut = text('cut off');
    const signed = text('', { signature: 's' });
    expect(sendableDetails([signed, cut])).toEqual([signed]);
    expect(sendableDetails([text('a', { ...gemini, signature: 's' }), encrypted('AA', gemini)])).toEqual([
      encrypted('AA', gemini),
    ]);
    // Without a format the text is taken for Claude's, as OpenRouter's own SDK does.
    expect(sendableDetails([{ type: 'reasoning.text', text: 'a' }, summary('b')])).toEqual([summary('b')]);
    const other = [{ type: 'reasoning.text', text: 'a', format: 'unknown' }, summary('b')];
    expect(sendableDetails(other)).toBe(other);
  });

  it('counts a signature for what it holds, beside words that may be a short version', () => {
    expect(detailChars([text('x'.repeat(100), { signature: 's'.repeat(40) })])).toBe(100);
    expect(detailChars([text('x'.repeat(10), { signature: 's'.repeat(400) }), encrypted('d'.repeat(40))])).toBe(330);
  });
});

const remote = (over: Partial<RemoteModel> = {}): RemoteModel => ({
  provider: 'openrouter',
  kind: 'openai',
  id: 'anthropic/claude-opus-5.6',
  baseUrl: `${router.base}/v1`,
  apiKey: 'k',
  keyHint: '',
  headers: {},
  body: {},
  ...over,
});
const hi: ChatRequest = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };

async function doneOf(reply: Reply, backend = new OpenAIBackend(remote()), fake = router) {
  fake.script = [reply];
  for await (const ev of backend.chat(hi)) if (ev.type === 'done') return ev;
  throw new Error('no reply');
}

describe('a reply from OpenRouter', () => {
  const pieces = [[text('Let me ')], [text('look.')], [signature('s1')], [encrypted('AA')]];
  const whole = [text('Let me look.', { signature: 's1' }), encrypted('AA')];

  it('ends with its reasoning joined, beside the text a client shows', async () => {
    const done = await doneOf({ reasoningDetails: pieces, content: 'ok' });
    expect(done.reasoningDetails).toEqual(whole);
    expect(done).toMatchObject({ thinking: 'Let me look.', content: 'ok' });
  });

  it.each(['json', 'event'] as const)('keeps the entries of a reply sent whole (%s) as they are', async (how) => {
    const entries = [summary('one'), summary('two')];
    expect((await doneOf({ reasoningDetails: [entries], content: 'ok', whole: how })).reasoningDetails).toEqual(
      entries,
    );
  });

  it('has an empty list when the server sent one, and none when it sent none', async () => {
    expect((await doneOf({ reasoningDetails: [[]], content: 'ok' })).reasoningDetails).toEqual([]);
    expect((await doneOf({ reasoningDetails: [], content: 'ok', whole: 'json' })).reasoningDetails).toEqual([]);
    expect(await doneOf({ content: 'ok' })).not.toHaveProperty('reasoningDetails');
  });

  it('has none when a piece could not be read', async () => {
    const done = await doneOf({ reasoningDetails: [[text('a')], [null as never]], content: 'ok' });
    expect(done).not.toHaveProperty('reasoningDetails');
  });

  it('is the only one whose reasoning is kept', async () => {
    const reply = { reasoningDetails: pieces, content: 'ok' };
    const other = await doneOf(reply, new OpenAIBackend(remote({ provider: 'nous' })));
    const local = { provider: 'local', kind: 'llama-server', baseUrl: `${llama.base}/v1` } as const;
    const own = await doneOf(reply, new LlamaServerBackend(remote(local)), llama);
    for (const done of [other, own]) expect(done).not.toHaveProperty('reasoningDetails');
  });
});

/** A conversation with a tool call, whose reply reasoned. */
const messages: Message[] = [
  { role: 'user', content: 'what is here?' },
  {
    role: 'assistant',
    content: '',
    thinking: 'look',
    tool_calls: [{ function: { name: 'ls', arguments: { p: '.' } } }],
  },
  { role: 'tool', content: 'a.ts', tool_name: 'ls' },
];
const own = new Map([[1, [text('look', { signature: 's1' })]]]);

describe('a request that carries reasoning', () => {
  it('has it on its reply, unchanged, beside the content and the calls', () => {
    const [, reply] = toOpenAIMessages(messages, { own }) as Record<string, unknown>[];
    expect(reply).toMatchObject({ role: 'assistant', content: null, reasoning_details: own.get(1) });
    expect(reply.tool_calls).toHaveLength(1);
    expect(reply).not.toHaveProperty('reasoning_content');
    // With reasoning replayed as text, the entries stand in for the text.
    expect(toOpenAIMessages(messages, { own, reasoning: true })[1]).not.toHaveProperty('reasoning_content');
  });

  it('gives it to no other provider: the bytes are the same with it and without', async () => {
    const others = [
      { fake: router, backend: new OpenAIBackend(remote({ provider: 'nous' })) },
      {
        fake: llama,
        backend: new LlamaServerBackend(
          remote({ provider: 'local', kind: 'llama-server', baseUrl: `${llama.base}/v1` }),
        ),
      },
    ];
    for (const { fake, backend } of others) {
      for (const carried of [undefined, own])
        for await (const _ of backend.chat({ model: 'm', messages, replayThinking: true, ownReasoning: carried }));
      const [without, withIt] = fake.requests.map((r) => JSON.stringify(r));
      expect(withIt).toBe(without);
    }
  });

  it('is counted, for a server that reports no counts', () => {
    const big = new Map([[1, [text('', { signature: 's'.repeat(4000) })]]]);
    const size = (o: object) => estimatePrompt('m', { messages, ...o });
    expect(size({ ownReasoning: big })).toBeGreaterThan(size({}) + 500);
  });
});

const BOUND = 'messages.1.content.0: The block is bound to a different conversation';
const INVALID = 'messages.1.content.0: Invalid `signature` in `thinking` block';
/** An error as OpenRouter passes a provider's on: its own words say nothing. */
const passedOn = (message: string) => ({
  status: 400,
  message: 'Provider returned error',
  metadata: { raw: JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }) },
});

describe('a server that refuses the reasoning', () => {
  it('is told from one whose model cannot think', () => {
    expect(refusesReasoning(BOUND)).toBe(true);
    expect(refusesReasoning(JSON.stringify(passedOn(INVALID)))).toBe(true);
    expect(refusesReasoning('This model does not support thinking')).toBe(false);
    expect(refusesReasoning('Reasoning is mandatory for this endpoint and cannot be disabled.')).toBe(false);
  });

  const model = 'openrouter/anthropic/claude-opus-5.6';
  async function ask(o: Partial<ChatOptions> = {}) {
    setProviders({ openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'k' } });
    let refused = 0;
    const events: StreamEvent[] = [];
    const request = {
      model,
      messages,
      carries: undefined,
      holdsMoney: false,
      think: true,
      ownReasoning: own,
      onReasoningRefused: () => void refused++,
      ...o,
    };
    for await (const ev of chatStream('http://unused', request)) events.push(ev);
    return { refused, events };
  }
  const carried = () => router.requests.map((r) => JSON.stringify(r.messages).includes('reasoning_details'));
  const thinks = () => router.requests.map((r) => r.reasoning);

  it.each([
    ['in its own words', { error: { status: 400, message: INVALID } }],
    ['behind words of OpenRouter', { error: passedOn(BOUND) }],
    ['in the stream', { streamErrorValue: { code: 400, ...passedOn(INVALID) } }],
    ['in words about thinking', { error: { status: 400, message: 'Expected `thinking`, but found `text`' } }],
  ])('gets the request once more without it, and still with thinking: %s', async (_, reply) => {
    router.script = [reply, { content: 'ok' }, { content: 'ok' }];
    const { refused, events } = await ask();
    expect(refused).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: 'done', message: { content: 'ok' } });
    expect(carried()).toEqual([true, false]);
    await ask({ ownReasoning: undefined }); // and it still thinks in the next request
    expect(thinks()).toEqual([{ enabled: true }, { enabled: true }, { enabled: true }]);
  });

  it('is asked only once more', async () => {
    router.script = [{ error: passedOn(BOUND) }, { error: passedOn(BOUND) }];
    await expect(ask()).rejects.toThrow('Provider returned error');
    expect(router.requests).toHaveLength(2);
  });

  it('is not one that refuses Off: the reasoning goes along again', async () => {
    const mandatory = 'Reasoning is mandatory for this endpoint and cannot be disabled.';
    router.script = [{ error: { status: 400, message: mandatory } }, { content: 'ok' }];
    expect((await ask({ think: false })).refused).toBe(0);
    expect(carried()).toEqual([true, true]);
  });

  it('is not asked again once it has reasoned, though nobody could read that', async () => {
    router.script = [{ reasoningDetails: [[encrypted('AA')]], streamErrorValue: { code: 400, message: BOUND } }];
    await expect(ask()).rejects.toThrow('bound to a different conversation');
    expect(router.requests).toHaveLength(1);
  });

  it('is read fast, however long its answer is', async () => {
    const started = Date.now();
    for (const reply of [
      { error: { status: 400, message: 'a/'.repeat(100_000) } },
      { streamErrorValue: { message: 'a/'.repeat(100_000) } },
    ]) {
      router.script = [reply];
      await expect(ask({ ownReasoning: undefined })).rejects.toThrow('a/a/');
    }
    expect(Date.now() - started).toBeLessThan(5000); // it took 22 seconds
  });

  it('is not asked again once something was shown', async () => {
    router.script = [{ content: 'The ', streamErrorValue: { code: 400, message: BOUND } }];
    await expect(ask()).rejects.toThrow('bound to a different conversation');
    expect(router.requests).toHaveLength(1);
  });
});

describe('the text of reasoning that came as details', () => {
  const claude = 'openrouter/anthropic/claude-opus-5.6';
  const reply = (ownReasoning?: StoredMessage['ownReasoning']): StoredMessage => ({
    role: 'assistant',
    content: 'ok',
    thinking: 'hm '.repeat(400),
    by: claude,
    ...(ownReasoning ? { ownReasoning } : {}),
  });
  const sent = (m: StoredMessage, to: string) => {
    setProviders(DEFAULT_PROVIDERS);
    return canonicalMessage(m, 'preserve', to).thinking;
  };

  it('never goes through OpenRouter, also when the details are gone, and is not counted there', () => {
    for (const own of [{ details: [], answered: '0' }, 'gone'] as const)
      for (const to of [claude, 'openrouter/openai/gpt-6']) {
        expect(sent(reply(own), to)).toBeUndefined();
        expect(messageTokens(to, 'preserve', 0)(reply(own))).toBeLessThan(5);
      }
    expect(sent(reply(), claude)).toBe(reply().thinking);
  });

  it('goes to any other model as it always did', () => {
    for (const to of ['qwen3:4b', 'local/magpie', 'nous/Hermes-4-70B']) {
      expect(sent(reply('gone'), to)).toBe(reply().thinking);
      expect(canonicalMessage(reply('gone'), 'preserve', to)).toEqual(canonicalMessage(reply(), 'preserve', to));
      expect(messageTokens(to, 'preserve', 0)(reply('gone'))).toBeGreaterThan(200);
    }
  });
});

describe('which reasoning goes back', () => {
  const model = 'openrouter/anthropic/claude-opus-5.6';
  const prefix = { system: 'sys', tools: [] };
  type Prefix = { system: string; tools: Tool[] };
  const built = (history: StoredMessage[], over: Partial<Prefix> = {}, to = model) => {
    setProviders(DEFAULT_PROVIDERS);
    const req: BuiltRequest = buildRequest({ prefix: { ...prefix, ...over }, history, reasoning: 'drop', model: to });
    return carriedReasoning(req, history, to);
  };
  const user = (content: string): StoredMessage => ({ role: 'user', kind: 'owner', content });
  const signed = (s: string) => [text(s, { signature: s })];
  /** `history` with one more reply, kept as a session keeps it. */
  const answered = (history: StoredMessage[], o: Partial<StoredMessage> & { details?: ReasoningDetail[] } = {}) => {
    const { details, ...more } = o;
    const answer = built(history, {}, more.by ?? model)?.answered as string;
    const kept = details ? { ownReasoning: { details, answered: answer } } : {};
    return [...history, { role: 'assistant', content: 'ok', by: model, ...kept, ...more } as StoredMessage];
  };
  /** Three questions, each with a reply that reasoned. */
  const three = () => {
    let history: StoredMessage[] = [];
    for (const q of ['one', 'two', 'three']) history = answered(history.concat(user(q)), { details: signed(q) });
    return history;
  };
  const places = (history: StoredMessage[], ...rest: [Partial<Prefix>?, string?]) =>
    [...(built(history, ...rest)?.details.keys() ?? [])].sort();

  it('is all of it while nothing before it changed', () => {
    const history = [...three(), user('four')];
    expect(places(history)).toEqual([2, 4, 6]);
    expect(built(history)?.details.get(4)).toEqual(signed('two'));
    expect(built(history)?.replies).toEqual(
      new Map([1, 3, 5].map((at, i) => [history[at], signed(['one', 'two', 'three'][i])])),
    );
  });

  it('is what came after a change, never with a piece missing in between', () => {
    const [q1, a1, q2, a2, ...rest] = three();
    const changed = { ...q2, content: 'TWO' };
    expect(places([q1, a1, changed, a2, ...rest])).toEqual([]);
    // Written after the change, it knows no other text; what is older still matches, but would leave a gap.
    const history = answered([q1, a1, changed, a2, user('three')], { details: signed('three') });
    expect(places([...history, user('four')])).toEqual([6]);
  });

  it('passes over a reply without any, or with none that a server takes', () => {
    let history = answered([user('one')], { details: signed('one') });
    history = answered([...history, user('two')]);
    history = answered([...history, user('three')], { details: [text('cut off')] });
    history = answered([...history, user('four')], { details: signed('four') });
    expect(places(history)).toEqual([2, 8]);
  });

  it('ends at a reply whose reasoning is gone, which those after it were written with', () => {
    const history = three();
    const lost = (at: number) => history.map((m, i) => (i === at ? { ...m, ownReasoning: 'gone' as const } : m));
    expect([1, 3, 5].map((at) => places(lost(at)))).toEqual([[4, 6], [6], []]);
    // Damaged in a save, it is no other: what is before it would leave a gap.
    const damaged = history.map((m, i) => (i === 3 ? { ...m, ownReasoning: { details: 'x' } as never } : m));
    expect(places(damaged.map(withReadReasoning))).toEqual([6]);
  });

  it('is what came since a refusal in another mode, also back in the first', () => {
    const first = three();
    const other = { system: 'other' };
    const asked = [...first, user('elsewhere')];
    const elsewhere: StoredMessage = {
      role: 'assistant',
      content: 'ok',
      by: model,
      ownReasoning: { details: signed('elsewhere'), answered: built(asked, other)!.answered },
    };
    const refused = built([...asked, elsewhere], other)!;
    expect([...refused.details.keys()]).toEqual([8]);
    const marked = withReasoningRefused([...asked, elsewhere], refused.replies);
    expect(places(marked)).toEqual([]);
    expect(places(answered([...marked, user('back')], { details: signed('back') }))).toEqual([10]);
  });

  it('takes an empty list along with the rest, and goes on past one that no longer fits', () => {
    const middle = answered([...answered([user('one')], { details: signed('one') }), user('two')], { details: [] });
    const history = answered([...middle, user('three')], { details: signed('three') });
    expect([...built(history)!.details].map(([at, d]) => [at, d.length]).sort()).toEqual([
      [2, 1],
      [4, 0],
      [6, 1],
    ]);
    // An empty list holds nothing that could be missing.
    const [q1, a1, q2, a2, ...rest] = history;
    const moved = { ...a2, ownReasoning: { details: [], answered: '0'.repeat(64) } };
    expect(places([q1, a1, q2, moved, ...rest])).toEqual([2, 6]);
  });

  it('ends at a reply of another model that reasoned, and is none for that model', () => {
    const other = 'openrouter/openai/gpt-6';
    const history = answered([...three(), user('four')], { by: other, details: [encrypted('AA')] });
    expect(places(history)).toEqual([]);
    expect(places(history, {}, other)).toEqual([8]);
  });

  it('is none after the system prompt or the tools changed, and none at all for a model elsewhere', () => {
    expect(places(three())).toEqual([2, 4, 6]);
    expect(places(three(), { system: 'other' })).toEqual([]);
    const tools: Tool[] = [{ type: 'function', function: { name: 'ls', description: 'Lists files.' } }];
    expect(places(three(), { tools })).toEqual([]);
    for (const elsewhere of ['nous/Hermes-4-70B', 'local/magpie', 'qwen3:4b'])
      expect(built(three(), {}, elsewhere)).toBeUndefined();
  });

  it('counts what is sent, so a tool result that was trimmed is a change', () => {
    const call = { tool_calls: [{ function: { name: 'ls', arguments: {} } }], content: '' };
    const asked = answered([user('one')], { ...call, details: signed('one') });
    const result: StoredMessage = { role: 'tool', tool_name: 'ls', content: 'a.ts' };
    const history = answered([...asked, result], { details: signed('two') });
    expect(places(history)).toEqual([2, 4]);
    // What only a transcript reads is no change; what the model reads is.
    expect(places([...asked, { ...result, failed: true, at: 5 }, history[3]])).toEqual([2, 4]);
    expect(places([...asked, { ...result, content: '[removed]' }, history[3]])).toEqual([]);
  });

  it('reads a saved reply strictly: anything damaged is gone', () => {
    const reply = three()[1];
    const good = reply.ownReasoning as OwnReasoning;
    const gone: StoredMessage = { ...reply, ownReasoning: 'gone' };
    for (const kept of [reply, gone, { ...reply, ownReasoning: { ...good, details: [] } }])
      expect(withReadReasoning(kept)).toBe(kept);
    const damaged: unknown[] = [
      null,
      'x',
      {},
      { ...good, answered: undefined },
      { ...good, answered: 'abc' },
      { ...good, details: [{ type: 'reasoning.text', text: 5 }] },
      { ...good, details: 'x' },
    ];
    for (const ownReasoning of damaged)
      expect(withReadReasoning({ ...reply, ownReasoning } as StoredMessage)).toEqual(gone);
    expect(withReadReasoning({ ...reply, role: 'user' })).not.toHaveProperty('ownReasoning');
  });
});
