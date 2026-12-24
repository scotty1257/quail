import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS } from '../src/config';
import { contextOverflow } from '../src/llm/backend';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { FakeOpenAI } from './fake-openai';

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

async function session(patch: Partial<Config> = {}, mode: 'chat' | 'code' = 'chat'): Promise<Session> {
  const { createSession } = await import('../src/modes');
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    context: { default: 32768 },
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models: { ...DEFAULTS.models, code: 'fake/m', chat: 'fake/m', heavy: '', fast: 'fake/m' },
    ...patch,
  };
  return createSession({ config, mode, cwd: mkdtempSync(join(tmpdir(), 'quail-overflow-')), model: 'fake/m' });
}

async function run(s: Session, input: string, signal = new AbortController().signal) {
  const evs: AgentEvent[] = [];
  for await (const e of s.run(input, { signal, approve: async () => 'yes' })) evs.push(e);
  return evs;
}
const notices = (evs: AgentEvent[]) => evs.flatMap((e) => (e.type === 'notice' ? [e.text] : []));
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
    const evs = await run(s, `what went wrong? ${prose(60000)}`);
    expect(server.refused).toBe(0);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    const sent = lastOf(requests().at(-1));
    expect(sent).toMatch(/what went wrong\? OPENING[\s\S]*\n\[… \d+ characters left out …\]\n[\s\S]*CLOSING$/);
    expect(notices(evs).find((t) => t.startsWith('Too long'))).toMatch(
      /^Too long for fake\/m's context window \(32,768 tokens\), so quail left out the middle of your message \([\d,]+ of [\d,]+ characters\)\. To have all of it read, send it in parts/,
    );
    // Said once: the next message has nothing left out of it.
    expect(notices(await run(s, 'thanks')).some((t) => /left out/.test(t))).toBe(false);
  });

  it('shortens a tool result, and says so', async () => {
    server.window = 8192;
    const tools = { ...DEFAULTS.tools, maxOutputTokens: 200_000 };
    const s = await session({ tools, context: { default: 8192 } }, 'code');
    writeFileSync(join(s.cwd, 'huge.txt'), `${prose(200)}\n`.repeat(300));
    server.script = [{ tool_calls: [read('huge.txt')] }];
    const evs = await run(s, 'read huge.txt');
    expect(server.refused).toBe(0);
    expect(answer(s)).toMatchObject({ role: 'assistant', content: 'done' });
    expect(evs.filter((e) => e.type === 'tool_start')).toHaveLength(1);
    expect(notices(evs).some((t) => /left out the middle of the output of read_file \(/.test(t))).toBe(true);
    expect(s.conversation.view.messages[0].content).toMatch(/read huge\.txt$/);
  });

  it('ends the turn with why when even the instructions fill the window', async () => {
    server.window = 1500;
    const s = await session({}, 'code');
    await expect(run(s, 'hello')).rejects.toThrow(
      /doesn't fit fake\/m's context window \(1,500 tokens\) even after quail made room: the instructions and tools alone take about [\d,]+\. Switch to a model with a larger window with \/model/,
    );
    expect(server.refused).toBe(2);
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
    // Only a conversation of one message longer than the window loses text, and it says so.
    expect(told.length).toBe(messages.length === 1 ? 1 : 0);
    expect(server.refused).toBe(0);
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
  ])('reads the sizes in "%s"', (message, sizes) => {
    expect(contextOverflow(message)).toEqual({ tokens: undefined, window: undefined, ...sizes });
  });

  it('is undefined for an error about something else', () => {
    expect(contextOverflow('Rate limit reached: 6000 tokens per minute')).toBeUndefined();
    expect(contextOverflow('context size must be a positive number')).toBeUndefined();
  });
});
