import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { runEval, type Task } from '../src/eval';
import { switchMode } from '../src/interaction/lifecycle';
import { replayFrames } from '../src/interaction/replay';
import { conversationFile } from '../src/interaction/share';
import { forgetThinkMarks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { serverAddress, startServer } from '../src/serve';
import * as store from '../src/store/db';
import { onTelemetry } from '../src/telemetry';
import type { Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

/** Claude's reasoning through a conversation: which of it goes back, and where it must never go. */

const router = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
beforeAll(async () => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-own-')), 't.db'));
  await Promise.all([router.start(), llama.start()]);
});
afterAll(() => {
  router.close();
  llama.close();
  store.closeDb();
  vi.unstubAllEnvs();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  forgetThinkMarks();
  router.reset();
  llama.reset();
});

const CLAUDE = 'openrouter/anthropic/claude-opus-5.6';
const GPT = 'openrouter/openai/gpt-6';
const LOCAL = 'local/magpie';

async function session(o: { model?: string; mode?: Mode; patch?: Partial<Config>; saved?: string } = {}) {
  const { createSession } = await import('../src/modes');
  const { model = CLAUDE, mode = 'code' } = o;
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    escalateAfter: 0,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    local: { ...DEFAULTS.local, start: false },
    models: { ...DEFAULTS.models, chat: model, code: model, work: model, heavy: '', fast: model, embed: '' },
    ...o.patch,
  };
  config.providers = {
    openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'k' },
    local: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
  };
  setProviders(config.providers);
  const saved = o.saved === undefined ? undefined : store.loadSession(o.saved);
  const cwd = saved?.cwd ?? mkdtempSync(join(tmpdir(), 'quail-own-project-'));
  for (let i = 0; i < 12; i++) writeFileSync(join(cwd, `${i}.txt`), `alpha ${i}\n`);
  const s = createSession({ config, mode, cwd, model, ...(saved ? { id: saved.id, messages: saved.messages } : {}) });
  s.hostedRetryMs = 1;
  return s;
}

async function run(s: Session, text: string) {
  const events: AgentEvent[] = [];
  for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
    events.push(e);
  return events;
}

/** A reply that reasoned about `words`, signed as Claude signs it. */
const thought = (words: string, reply: Reply = {}): Reply => ({
  reasoningDetails: [
    [{ type: 'reasoning.text', text: `${words} `, format: 'anthropic-claude-v1', index: 0 }],
    [{ type: 'reasoning.text', signature: `signed-${words}`, format: 'anthropic-claude-v1', index: 0 }],
  ],
  ...reply,
});
const whole = (words: string) => [
  { type: 'reasoning.text', text: `${words} `, format: 'anthropic-claude-v1', index: 0, signature: `signed-${words}` },
];
const call = (name: string, args: Record<string, unknown> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});
let reads = 0;
/** Reads another file each time: quail stops a call that repeats. */
const read = (): Reply => call('read_file', { path: `${reads++ % 12}.txt` });
/** An answer too long to stay through a compaction. */
const LONG = Array.from({ length: 6000 }, (_, i) => `word${i}`).join(' ');

type Sent = { role: string; content: unknown; reasoning_details?: { signature?: string }[] };
const messagesOf = (request: Record<string, unknown>) => request.messages as Sent[];
/** What each request to `fake` carried of the reasoning, by the words of it. */
const carried = (fake = router) =>
  fake.requests.map((r) =>
    messagesOf(r).flatMap((m) => m.reasoning_details?.map((d) => d.signature?.replace('signed-', '')) ?? []),
  );
const kept = (messages: readonly Message[]) => messages.filter((m) => 'ownReasoning' in m).length;

/** Whether each request starts with the bytes of the one before it. */
const extending = (fake: FakeOpenAI) => {
  const sent = fake.requests.map((r) => [r.tools, ...messagesOf(r)].map((m) => JSON.stringify(m)));
  return sent.slice(1).map((now, i) => sent[i].every((m, k) => m === now[k]));
};

const BOUND = {
  status: 400,
  message: 'Provider returned error',
  metadata: { raw: '{"error":{"message":"messages.1.content.0: The block is bound to a different conversation"}}' },
};

describe('requests in a long turn', () => {
  // Claude refuses its reasoning once an earlier message changes, so what quail adds to the newest one has to stay.
  it.each([
    ['openrouter', CLAUDE, router],
    ['llama-server', LOCAL, llama],
  ] as const)('only ever add to the one before, reminders and plan included: %s', async (_, model, fake) => {
    const s = await session({ model });
    s.planMode = true;
    const steps = Array.from({ length: 9 }, read);
    fake.script = [
      read(),
      read(),
      call('exit_plan', { plan: '1. read\n2. edit\n3. test' }),
      ...steps,
      { content: 'ok' },
    ];
    await run(s, 'go');
    fake.script = [read(), { content: 'bye' }];
    await run(s, 'and now?');
    const last = JSON.stringify(messagesOf(fake.requests.at(-1)!));
    expect(last).toContain('PLAN MODE (read-only)');
    expect(last).toContain('Your plan (update it');
    expect(fake.requests).toHaveLength(15);
    expect(extending(fake)).toEqual(Array.from({ length: 14 }, () => true));
  });
});

describe('a hosted model that signs its reasoning', () => {
  it('gets all of it back between tool calls and messages, unchanged, and every request extends the one before', async () => {
    const s = await session();
    s.planMode = true; // a reminder on the messages, which must not count as a change
    router.script = [thought('one', read()), thought('two', read()), thought('three', { content: 'done' })];
    await run(s, 'read it twice');
    router.script = [{ content: 'plain' }, thought('four', { content: 'bye' }), { content: 'end' }];
    for (const text of ['thanks', 'more', 'last']) await run(s, text);
    expect(carried()).toEqual([
      [],
      ['one'],
      ['one', 'two'],
      ['one', 'two', 'three'],
      ['one', 'two', 'three'],
      ['one', 'two', 'three', 'four'],
    ]);
    const [, , reply] = messagesOf(router.requests[1]);
    expect(Object.keys(reply)).toEqual(['role', 'content', 'reasoning_details', 'tool_calls']);
    expect(reply.reasoning_details).toEqual(whole('one'));
    expect(extending(router)).toEqual([true, true, true, true, true]);
    expect(s.perf.prefixBreaks).toBe(0);
  });

  it('gets none of it from before a compaction, whose summary was asked for with all of it', async () => {
    const s = await session({ patch: { context: { default: 40_000 } } });
    router.script = [thought('one', { content: LONG }), thought('two', { content: 'short' })];
    await run(s, 'one');
    await run(s, 'two');
    router.requests = [];
    router.script = [{ content: JSON.stringify({ task: 't', progress: 'p' }) }];
    expect(await s.compact()).toBe('compacted');
    expect(carried()).toEqual([['one', 'two']]);
    expect(kept(s.conversation.view.messages)).toBe(0);
    router.script = [thought('three', read()), { content: 'ok' }];
    await run(s, 'three');
    expect(carried().slice(1)).toEqual([[], ['three']]);
  });

  it('gets none of it in another mode, whose instructions and tools are others', async () => {
    const s = await session();
    router.script = [thought('code', { content: 'a' })];
    await run(s, 'one');
    const chat = switchMode(s, 'chat');
    router.script = [thought('chat', { content: 'b' }), { content: 'c' }];
    await run(chat, 'two');
    await run(chat, 'three');
    expect(carried()).toEqual([[], [], ['chat']]);
  });

  it('gets only its own: none goes to another model, and none of that one comes back to it', async () => {
    const s = await session();
    router.script = [thought('claude', { content: 'a' })];
    await run(s, 'one');
    s.model = GPT;
    router.script = [
      { reasoningDetails: [[{ type: 'reasoning.encrypted', data: 'QUJD' }]], content: 'b' },
      { content: 'c' },
    ];
    await run(s, 'two');
    await run(s, 'three');
    s.model = CLAUDE;
    router.script = [{ content: 'd' }];
    await run(s, 'four');
    const sent = router.requests.map((r) => messagesOf(r).flatMap((m) => m.reasoning_details ?? []));
    expect(sent).toEqual([[], [], [{ type: 'reasoning.encrypted', data: 'QUJD' }], []]);
    s.model = LOCAL;
    await run(s, 'five');
    expect(JSON.stringify(llama.requests)).not.toMatch(/reasoning_details|signed-|QUJD/);
  });

  it('gets it again after the conversation is reopened, but nothing that was damaged in the save', async () => {
    const s = await session();
    router.script = [thought('one', read()), thought('two', { content: 'done' })];
    await run(s, 'go');
    const id = s.savedId!;
    const again = await session({ saved: id });
    router.requests = [];
    router.script = [{ content: 'ok' }];
    await run(again, 'and?');
    expect(carried()).toEqual([['one', 'two']]);

    const row = store.loadSession(id)!;
    const messages = row.messages.map((m) => {
      const own = (m as { ownReasoning?: { details: object[] } }).ownReasoning;
      return own ? { ...m, ownReasoning: { ...own, details: [{ ...own.details[0], text: 7 }] } } : m;
    });
    store.saveSession(row, messages as Message[]);
    router.requests = [];
    router.script = [{ content: 'ok' }];
    const damaged = await session({ saved: id });
    expect(kept(damaged.conversation.view.messages)).toBe(0);
    await run(damaged, 'and?');
    expect(carried()).toEqual([[]]);
  });

  it('is asked once more without it when its server refuses it, and never gets that again', async () => {
    const s = await session();
    s.think = true;
    router.script = [
      thought('one', read()),
      thought('two', read()),
      { error: BOUND },
      thought('three', read()),
      thought('four', { content: 'done' }),
    ];
    const events = await run(s, 'go');
    expect(events.filter((e) => e.type === 'notice')).toEqual([]);
    expect(carried()).toEqual([[], ['one'], ['one', 'two'], [], ['three']]);
    router.script = [{ content: 'ok' }];
    const again = await session({ saved: s.savedId });
    again.think = true;
    await run(again, 'more');
    expect(carried().at(-1)).toEqual(['three', 'four']);
    // It still thinks: the refusal was not read as a model that can't.
    expect(router.requests.at(-1)?.reasoning).toEqual({ enabled: true });
  });

  it('finishes a summary whose server refuses it', async () => {
    const s = await session({ patch: { context: { default: 40_000 } } });
    router.script = [thought('one', { content: LONG }), thought('two', { content: 'short' })];
    await run(s, 'one');
    await run(s, 'two');
    router.requests = [];
    router.script = [{ error: BOUND }, { content: JSON.stringify({ task: 't', progress: 'p' }) }];
    expect(await s.compact()).toBe('compacted');
    expect(carried()).toEqual([['one', 'two'], []]);
  });

  it('has it counted in the size of the conversation', async () => {
    const s = await session();
    const long = 's'.repeat(40_000);
    router.script = [thought('one', { content: 'ok' })];
    await run(s, 'hi');
    const signed = [{ type: 'reasoning.text', text: '', signature: long, format: 'anthropic-claude-v1' }];
    router.script = [{ reasoningDetails: [signed], content: 'ok' }];
    await run(s, 'hi');
    router.script = [{ content: 'ok' }];
    const events = await run(s, 'hi');
    const request = events.find((e) => e.type === 'request');
    expect(request).toMatchObject({ type: 'request' });
    const [, before, now] = router.requests.map((r) => JSON.stringify([r.messages, r.tools]).length / 4);
    expect(request?.type === 'request' && request.newTokens).toBeGreaterThan((now - before) / 2);
  });
});

describe('the reasoning kept for a model', () => {
  const NEVER_OUT = /signed-|ownReasoning|reasoning_?details/i;

  it('is in the save, and in nothing that leaves the conversation', async () => {
    const records: unknown[] = [];
    const off = onTelemetry((r) => records.push(r));
    const s = await session();
    router.script = [thought('one', read()), thought('two', { content: 'done' })];
    const events = await run(s, 'go');
    off();
    const { messages } = s.conversation.view;
    expect(kept(messages)).toBe(2);
    expect(JSON.stringify(store.loadSession(s.savedId!)?.messages)).toContain('signed-one');
    const outside = {
      events,
      records,
      page: replayFrames(messages, s.tools, 0),
      html: conversationFile(messages, s, 'html'),
      markdown: conversationFile(messages, s, 'markdown'),
      title: s.title,
    };
    expect(records.length).toBeGreaterThan(0);
    for (const [where, what] of Object.entries(outside)) expect(JSON.stringify(what), where).not.toMatch(NEVER_OUT);
  });

  it('is in neither what `quail serve` answers nor the record of an eval', async () => {
    const s = await session();
    const server = await startServer(s.config, { port: 0, token: 't', root: s.cwd });
    try {
      const headers = { Authorization: 'Bearer t', 'Content-Type': 'application/json' };
      const at = (path: string) => `${serverAddress(server)}/sessions${path}`;
      const post = async (path: string, body: object) =>
        (await fetch(at(path), { method: 'POST', headers, body: JSON.stringify(body) })).text();
      const { id } = JSON.parse(await post('', { mode: 'code', cwd: s.cwd }));
      router.script = [thought('one', read()), thought('two', { content: 'done' }), { content: 'ok' }];
      const events = [await post(`/${id}/messages`, { input: 'go' }), await post(`/${id}/messages`, { input: 'and?' })];
      expect(carried().at(-1)).toEqual(['one', 'two']);
      const conversation = await (await fetch(at(`/${id}`), { headers })).text();
      expect(conversation).toContain('done');
      for (const answer of [...events, conversation]) expect(answer).not.toMatch(NEVER_OUT);
    } finally {
      server.close();
    }

    router.script = [thought('one', read()), thought('two', { content: 'done' })];
    const records = mkdtempSync(join(tmpdir(), 'quail-own-records-'));
    const task: Task = { id: 'look', suite: 'code', prompt: 'go', files: { '0.txt': 'x' }, check: () => true };
    await runEval(s.config, [CLAUDE], [task], () => {}, 1, records);
    const [record] = readdirSync(records, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.json'));
    const recorded = readFileSync(join(records, record), 'utf8');
    expect(recorded).toContain('done');
    expect(recorded).not.toMatch(NEVER_OUT);
  });
});
