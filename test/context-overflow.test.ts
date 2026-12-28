import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { asSent } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { contextOverflow } from '../src/llm/backend';
import { DEFAULT_PROVIDERS, localProvider, setProviders } from '../src/llm/providers';
import { reloadTuned } from '../src/models/tune';
import { loadSessionById } from '../src/store/db';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { gguf } from './gguf-builder';

/**
 * A conversation that outgrows the model's window (#346): llama-server refuses the request with a 400, and so did
 * every later one, /compact included, because a summary carries the whole conversation too. quail now makes room
 * first, by what the next request carries and not by the last reply's count, and when a server refuses it anyway.
 */
const server = new FakeOpenAI('llama');
beforeAll(() => server.start());
afterAll(() => server.close());
beforeEach(() => {
  server.reset();
  server.routerModels = undefined;
  server.responder = (body) => (isSummary(body) ? { content: SUMMARY } : undefined);
  setProviders({ ...DEFAULT_PROVIDERS, fake: { baseUrl: `${server.base}/v1`, apiKey: 'k' } });
});

type Body = { messages: { role: string; content: string }[]; tools?: unknown };
const requests = () => server.requests as unknown as Body[];
const lastOf = (body: unknown) => String((body as Body).messages.at(-1)?.content);
const isContinuedSummary = (body: unknown) => lastOf(body).startsWith('[compaction]');
const isSummary = (body: unknown) => isContinuedSummary(body) || lastOf(body).startsWith('<earlier_turns>');
const SUMMARY = JSON.stringify({ task: 'the trip', constraints: [], decisions: [], files: [], progress: 'planned' });

/** Prose of about `tokens` tokens as the fake server counts them, opening and closing with words to look for. */
const prose = (tokens: number) => `OPENING ${'lorem ipsum '.repeat(Math.floor(tokens / 3))}CLOSING`;

async function session(
  patch: Partial<Config> = {},
  mode: 'chat' | 'code' = 'chat',
  model = 'fake/m',
): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    context: { default: 32768 },
    local: { ...DEFAULTS.local, start: false },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: model, chat: model, heavy: '', fast: model },
    ...patch,
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-overflow-'));
  // Without the browser tool, which only a Mac has: the prompt has to fill the window alike on every machine.
  return createSession({ config, mode, cwd, model, browser: false });
}

async function run(s: Session, input: string, signal = new AbortController().signal) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
/** What the conversation says, in memory and as saved: these must never lose a word because a server refused. */
const kept = (s: Session) => {
  const now = s.conversation.view.messages.map((m) => m.content);
  expect(loadSessionById(s.id)?.messages.map((m) => m.content)).toEqual(now);
  return now;
};
const answer = (s: Session) => s.conversation.view.messages.at(-1);
const read = (path: string) => ({ function: { name: 'read_file', arguments: { path, limit: 1000 } } });

/** Three turns that fill about half the window: under the compaction trigger. */
async function longChat(s: Session) {
  for (let i = 0; i < 3; i++) await run(s, `question ${i} ${prose(4500)}`);
  expect(requests().some(isSummary)).toBe(false);
}

describe('a conversation that outgrows the window', () => {
  it('makes room for a big message before sending it, with a summary the server has cached', async () => {
    server.window = 32768;
    const s = await session();
    await longChat(s);
    const before = requests().at(-1)!;
    const evs = await run(s, `look at this log: ${prose(17000)}`);
    expect(server.refused).toBe(0);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(evs.some((e) => e.type === 'compacted' && e.before > 1)).toBe(true);
    // The summary continues what the server last read, byte for byte; only the message that didn't fit is left out.
    const summary = requests().find(isSummary)!;
    expect(isContinuedSummary(summary)).toBe(true);
    expect(summary.messages.slice(0, before.messages.length)).toEqual(before.messages);
    expect(summary.messages.some((m) => m.content.includes('look at this log'))).toBe(false);
    // The message itself goes out whole, after the summary of what came before it.
    expect(lastOf(requests().at(-1))).toMatch(/^<conversation_summary>[\s\S]*look at this log: OPENING/);
    expect(lastOf(requests().at(-1))).not.toMatch(/left out/);
    // The prefix the server caches is the same in every request of the conversation.
    for (const r of requests()) {
      expect(r.messages[0]).toEqual(before.messages[0]);
      expect(r.tools).toEqual(before.tools);
    }
  });

  it('answers a step whose tool results are more than the window holds, running each call once', async () => {
    server.window = 32768;
    const s = await session({}, 'code');
    for (let i = 0; i < 11; i++) writeFileSync(join(s.cwd, `f${i}.txt`), `file ${i} ${prose(5000)}`);
    server.script = [{ tool_calls: Array.from({ length: 11 }, (_, i) => read(`f${i}.txt`)) }];
    const evs = await run(s, 'read them all');
    expect(server.refused).toBe(0);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(evs.filter((e) => e.type === 'tool_start')).toHaveLength(11);
    expect(notices(evs)).toContain('Context nearly full — compacted older tool output');
  });

  it("points to /tune for a model on quail's own server, and counts on its window again once it has loaded", async () => {
    const models = mkdtempSync(join(tmpdir(), 'quail-overflow-models-'));
    mkdirSync(join(models, 'a'));
    writeFileSync(join(models, 'a', 'model.gguf'), gguf([['general.architecture', { str: 'llama' }]]));
    const port = Number(new URL(server.base).port);
    const providers = { ...DEFAULT_PROVIDERS, local: localProvider(port) };
    setProviders(providers);
    const local = { ...DEFAULTS.local, start: false, slotCache: false, port, models, ctxSize: { a: 32768 } };
    const s = await session({ local, providers }, 'chat', 'local/a');
    server.window = 16384;
    server.routerModels = [{ id: 'a', status: 'loaded', flags: ['--ctx-size', '16384'] }];
    server.presetFile = join(process.env.QUAIL_DATA_DIR ?? '', 'llama-models.ini');
    await run(s, `question one ${prose(5000)}`);
    await run(s, `question two ${prose(4500)}`);
    const evs = await run(s, `question three ${prose(3500)}`);
    expect(notices(evs)[0]).toBe(
      "local/a's server has a context window of 16,384 tokens, but quail counts on 32,768. Open /tune to load the model again with its new window, or to set the window to 16384.",
    );
    expect(s.numCtx).toBe(16384);
    await reloadTuned(s.config, 'local/a');
    expect(s.numCtx).toBe(32768);
  });

  it('makes room and asks again when the server has a smaller window than the config says', async () => {
    server.window = 16384;
    const s = await session();
    await run(s, `question one ${prose(5000)}`);
    await run(s, `question two ${prose(4500)}`);
    const evs = await run(s, `question three ${prose(3500)}`);
    expect(server.refused).toBe(1);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(notices(evs).slice(0, 2)).toEqual([
      "fake/m's server has a context window of 16,384 tokens, but [context] in config.toml says 32,768. Set it to 16384 for this model, so quail makes room in time.",
      "The conversation is longer than fake/m's context window (16,384 tokens) — making room and trying again",
    ]);
    // From here on the real window counts: nothing is refused again.
    expect(s.numCtx).toBe(16384);
    for (let i = 0; i < 4; i++) await run(s, `more ${prose(4000)}`);
    expect(server.refused).toBe(1);
  });

  it.each([
    ['counts more tokens than quail thought', { charsPerToken: 1.7, namesSizes: true }],
    ['does not say how long the request was', { charsPerToken: 2.2, namesSizes: false }],
  ])('makes room when the server %s', async (_, how) => {
    Object.assign(server, { window: 32768, ...how });
    const s = await session();
    const evs = await run(s, `what is this? ${prose(20000)}`);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(server.refused).toBeGreaterThan(0);
    expect(server.refused).toBeLessThan(4);
    expect(notices(evs).some((t) => /left out the middle of your message/.test(t))).toBe(true);
    await run(s, 'and now?');
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
  });
});

describe('one text longer than the window by itself', () => {
  it('sends the start and end of the message, and says what it left out', async () => {
    server.window = 32768;
    const s = await session();
    await longChat(s);
    const huge = `what went wrong? ${prose(60000)}`;
    const evs = await run(s, huge);
    expect(server.refused).toBe(1);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    const sent = lastOf(requests().at(-1));
    expect(sent).toMatch(/what went wrong\? OPENING[\s\S]*\n\[… \d+ characters left out …\]\n[\s\S]*CLOSING$/);
    expect(notices(evs).find((t) => t.startsWith('Too long'))).toMatch(
      /^Too long for fake\/m's context window \(32,768 tokens\), so quail left out the middle of your message \([\d,]+ of [\d,]+ characters\)\. To have all of it read, send it in parts/,
    );
    // Only the request is shorter: the conversation keeps every word, here and on disk.
    expect(kept(s).at(-2)).toContain(huge);
    // Said once: the next message has nothing left out of it, and goes after the bytes the server has read.
    const before = requests().at(-1)!.messages;
    expect(notices(await run(s, 'thanks')).some((t) => /left out/.test(t))).toBe(false);
    expect(requests().at(-1)!.messages.slice(0, before.length)).toEqual(before);
  });

  it('goes out whole after a switch to a model with a larger window', async () => {
    server.window = 32768;
    const s = await session({ context: { default: 131072, 'fake/m': 32768 } });
    const huge = `what went wrong? ${prose(60000)}`;
    await run(s, huge);
    expect(
      requests()
        .at(-1)!
        .messages.some((m) => m.content.includes(huge)),
    ).toBe(false);
    server.window = 131072;
    s.model = 'fake/large';
    const evs = await run(s, 'and now?');
    expect(notices(evs).some((t) => /left out/.test(t))).toBe(false);
    const whole = requests().at(-1)!.messages;
    expect(whole.some((m) => m.content.includes(huge))).toBe(true);
    // Only at the switch: the next request goes after the bytes this server has read.
    await run(s, 'thanks');
    expect(requests().at(-1)!.messages.slice(0, whole.length)).toEqual(whole);
  });

  it('is whole again for the small model when the heavy one refused it even shortened', async () => {
    const s = await session(
      {
        context: { default: 65536 },
        escalateAfter: 3,
        escalation: 'handover',
        models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: 'fake/heavy', fast: 'fake/m' },
      },
      'code',
    );
    const long = `what went wrong? ${prose(15000)}`;
    const asked: string[] = [];
    server.responder = (body) => {
      const { model } = body as unknown as { model: string };
      asked.push(`${model} ${JSON.stringify((body as Body).messages).includes(long) ? 'whole' : 'shortened'}`);
      if (model === 'heavy') return { error: { status: 400, message: 'prompt is too long' } };
      return asked.length > 3 ? { content: 'done' } : { tool_calls: [read(`missing${asked.length}.txt`)] };
    };
    await run(s, long);
    expect(asked).toEqual([...Array(3).fill('m whole'), 'heavy whole', 'heavy shortened', 'm whole']);
    expect(answer(s)?.content).toBe('done');
  });

  it('stays shortened after a switch to a model whose window is no larger, and in the conversation', async () => {
    server.window = 32768;
    const s = await session();
    const huge = `what went wrong? ${prose(60000)}`;
    await run(s, huge);
    await run(s, 'and then?');
    const before = requests().at(-1)!.messages;
    s.model = 'fake/other';
    // Making room for all of it would sum the message up, and take it out of the conversation.
    expect(notices(await run(s, 'and now?'))).toEqual([]);
    expect(requests().at(-1)!.messages.slice(0, before.length)).toEqual(before);
    expect(kept(s)[0]).toContain(huge);
    const asked = requests().at(-1)!.messages;
    await run(s, 'thanks');
    expect(requests().at(-1)!.messages.slice(0, asked.length)).toEqual(asked);
  });

  it('stays in the conversation after a switch to a model that would have to make room for all of it', async () => {
    server.window = 32768;
    const s = await session({ context: { default: 49152, 'fake/m': 32768 } });
    const long = `what went wrong? ${prose(33000)}`;
    await run(s, long);
    server.window = 49152;
    s.model = 'fake/larger';
    const evs = await run(s, 'and now?');
    expect(evs.some((e) => e.type === 'compacting')).toBe(false);
    expect(requests().some(isSummary)).toBe(false);
    expect(kept(s)[0]).toContain(long);
  });

  it('shortens a tool result, and says so', async () => {
    server.window = 8192;
    const tools = { ...DEFAULTS.tools, maxOutputTokens: 200_000 };
    const s = await session({ tools, context: { default: 8192 } }, 'code');
    writeFileSync(join(s.cwd, 'huge.txt'), `${prose(200)}\n`.repeat(300));
    server.script = [{ tool_calls: [read('huge.txt')] }];
    const evs = await run(s, 'read huge.txt');
    expect(server.refused).toBe(1);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(evs.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(notices(evs).some((t) => /left out the middle of the output of read_file \(/.test(t))).toBe(true);
    expect(s.conversation.view.messages[0].content).toMatch(/read huge\.txt$/);
  });

  it('stops when the owner presses Stop while room is being made', async () => {
    server.window = 32768;
    const s = await session();
    await longChat(s);
    server.responder = (body) => (isSummary(body) ? { hang: true } : undefined);
    const stop = new AbortController();
    const turn = run(s, `look: ${prose(17000)}`, stop.signal).catch(() => 'stopped');
    await vi.waitFor(() => expect(requests().some(isSummary)).toBe(true));
    const sent = requests().length;
    stop.abort();
    expect(await turn).toBe('stopped');
    expect(requests()).toHaveLength(sent);
  });
});

describe('a server that refuses', () => {
  /** Every request of the conversation is refused, whatever room is made; `summaries` says what a summary gets. */
  const refuseAll = (summaries: Reply = { error: { status: 500, message: 'down' } }) => {
    const refusal = { error: { status: 400, message: 'the request exceeds the available context size' } };
    server.responder = (body) => (isSummary(body) ? summaries : refusal);
  };
  const steps = () => requests().filter((r) => !isSummary(r));

  it.each([
    ['a summary was made', { content: SUMMARY }],
    ['no summary came', undefined],
  ])('gives up after two refusals, with the conversation as it was: %s', async (_, summaries) => {
    const s = await session();
    await longChat(s);
    const before = kept(s);
    const asked = steps().length;
    refuseAll(summaries);
    await expect(run(s, `and this? ${prose(500)}`)).rejects.toThrow(
      /^fake\/m's server still refuses the conversation as too long for its context window after quail made room, so the conversation is back as it was\. Switch to a model with a larger window with \/model/,
    );
    expect(steps()).toHaveLength(asked + 2);
    expect(kept(s)).toEqual([...before, expect.stringMatching(/<\/context>\n\nand this\? OPENING [^…]*CLOSING$/)]);
    expect(s.conversation.view.numbering).toMatchObject({ away: 0, turns: 0 });
    expect(s.conversation.view.summary).toBe('');
    // The next message is not held to what quail guessed about the server.
    expect(s.numCtx).toBe(32768);
    server.responder = undefined;
    await run(s, 'and now?');
    expect(answer(s)).toMatchObject({ content: 'done' });
    expect(requests().at(-1)!.messages).toHaveLength(before.length + 3); // the instructions, and both messages
  });

  it('changes nothing when its window is too small for the instructions alone, now or at the next message', async () => {
    const s = await session();
    await longChat(s);
    const before = kept(s);
    server.window = 300;
    for (const [i, input] of ['hello', 'hello again'].entries()) {
      const asked = requests().length;
      await expect(run(s, input)).rejects.toThrow(
        /^quail's instructions and tools alone take about [\d,]+ tokens, and fake\/m's context window is 300\. Switch to a model with a larger window with \/model, or start its server with a larger one and set that under \[context\] in config\.toml\.$/,
      );
      expect(requests()).toHaveLength(asked + 1);
      expect(kept(s).slice(0, before.length)).toEqual(before);
      expect(kept(s)).toHaveLength(before.length + i + 1);
    }
  });

  it('puts the conversation back when the owner presses Stop before the server took it', async () => {
    const s = await session();
    await longChat(s);
    const before = kept(s);
    refuseAll({ content: SUMMARY });
    const stop = new AbortController();
    const refusal = server.responder!;
    server.responder = (body) =>
      !isSummary(body) && lastOf(body).startsWith('<conv') ? { hang: true } : refusal(body);
    const turn = run(s, 'and this?', stop.signal).catch(() => 'stopped');
    await vi.waitFor(() => expect(lastOf(requests().at(-1))).toMatch(/^<conversation_summary>/));
    stop.abort();
    await turn;
    expect(kept(s).slice(0, -1)).toEqual([...before, expect.stringMatching(/<\/context>\n\nand this\?$/)]);
  });

  it('gets a shorter request, not a shorter conversation, when no summary can be made', async () => {
    const s = await session();
    await longChat(s);
    const before = kept(s);
    server.window = 9000;
    server.responder = (body) => (isSummary(body) ? { error: { status: 500, message: 'down' } } : undefined);
    const evs = await run(s, 'and now?');
    expect(answer(s)).toMatchObject({ content: 'done' });
    expect(kept(s)).toEqual([...before, expect.stringMatching(/<\/context>\n\nand now\?$/), 'done']);
    expect(notices(evs).some((t) => /dropped/.test(t))).toBe(false);
    expect(notices(evs).some((t) => /left out the middle of your message/.test(t))).toBe(true);
  });

  it('is believed about its window until it takes a longer prompt', async () => {
    server.window = 16384;
    const s = await session();
    await run(s, `one ${prose(20000)}`);
    expect(s.numCtx).toBe(16384);
    server.window = 32768;
    await run(s, `two ${prose(18000)}`);
    expect(server.refused).toBe(1);
    expect(s.numCtx).toBe(32768);
  });

  it('that names no window leaves [context] as it is for the next step', async () => {
    Object.assign(server, { window: 16384, namesSizes: false });
    const s = await session();
    await run(s, `one ${prose(20000)}`);
    expect(server.refused).toBe(1);
    expect(answer(s)).toMatchObject({ content: 'done' });
    expect(s.numCtx).toBe(32768);
  });

  it('is asked before anything is cut: a message only quail thinks is too long goes out whole', async () => {
    Object.assign(server, { window: 32768, charsPerToken: 8 });
    const s = await session();
    const evs = await run(s, `look: ${prose(40000)}`);
    expect(server.refused).toBe(0);
    expect(lastOf(requests()[0])).toMatch(/OPENING [\s\S]*CLOSING$/);
    expect(lastOf(requests()[0])).not.toMatch(/left out/);
    expect(notices(evs)).toEqual([]);
    expect(s.conversation.view.messages.map((m) => asSent(m, s.model))).toEqual(s.conversation.view.messages);
  });
});

describe('/compact on a conversation over the window', () => {
  const user = (content: string) => ({ role: 'user' as const, content });
  const reply = { role: 'assistant' as const, content: 'answer' };

  it.each([
    ['a long chat', [user(`one ${prose(15000)}`), reply, user(`two ${prose(15000)}`), reply, user('three'), reply]],
    ['a message the server refused', [user(`one ${prose(20000)}`), reply, user(`two ${prose(20000)}`)]],
    ['a single message longer than the window', [user(prose(60000))]],
  ])('works on %s, and the next message is answered', async (_, messages) => {
    server.window = 32768;
    const { Conversation } = await import('../src/agent/conversation');
    const s = await session();
    s.conversation = Conversation.load({ messages });
    const told: string[] = [];
    expect(await s.compact(undefined, { tell: (t) => told.push(t) })).toBe('compacted');
    expect(s.conversation.view.messages[0].content).toMatch(/^<conversation_summary>\nTask: the trip/);
    // The latest message stays whole, even when it is longer than the window by itself: the next one's summary covers it.
    expect(told).toEqual([]);
    expect(s.conversation.view.messages.map((m) => asSent(m, s.model))).toEqual(s.conversation.view.messages);
    expect(s.conversation.view.messages.at(-1)!.content.endsWith(messages.at(-1)!.content)).toBe(true);
    await run(s, 'so what is wrong?');
    expect(server.refused).toBe(0);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
  });

  it('asks for a shorter summary when the server refuses the first as too long', async () => {
    server.window = 16384;
    const { Conversation } = await import('../src/agent/conversation');
    const s = await session();
    s.conversation = Conversation.load({ messages: [user(prose(9000)), reply, user(prose(9000)), reply] });
    const told: string[] = [];
    expect(await s.compact(undefined, { tell: (t) => told.push(t) })).toBe('compacted');
    expect(server.refused).toBe(1);
    expect(told).toEqual([expect.stringMatching(/server has a context window of 16,384 tokens/)]);
    await run(s, 'go on');
    expect(server.refused).toBe(1);
  });
});

describe('contextOverflow', () => {
  it.each([
    [
      'request (135190 tokens) exceeds the available context size (131072 tokens), try increasing it',
      { tokens: 135190, window: 131072 },
    ],
    [
      "This endpoint's maximum context length is 32768 tokens. However, you requested about 40000 tokens (30000 of text input).",
      { tokens: 40000, window: 32768 },
    ],
    [
      "This model's maximum context length is 8192 tokens. However, your messages resulted in 10224 tokens.",
      { tokens: 10224, window: 8192 },
    ],
    ['prompt is too long: 210,000 tokens > 200,000 maximum', { tokens: 210000, window: 200000 }],
    [
      'The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).',
      { tokens: 1200000, window: 1048576 },
    ],
    [
      "This model's maximum prompt length is 131072 but the request contains 537812 tokens.",
      { tokens: 537812, window: 131072 },
    ],
    ['the request exceeds the available context size. try increasing the context size', {}],
    ['Input is too long for requested model.', {}],
  ])('reads the sizes in "%s"', (message, sizes) => {
    expect(contextOverflow(message)).toEqual({ tokens: undefined, window: undefined, ...sizes });
  });

  it('is undefined for an error about something else', () => {
    expect(contextOverflow('Rate limit reached: 6000 tokens per minute')).toBeUndefined();
    expect(contextOverflow('context size must be a positive number')).toBeUndefined();
  });
});
