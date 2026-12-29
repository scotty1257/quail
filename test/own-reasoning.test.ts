import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { runEval, type Task } from '../src/eval';
import { forkSession, switchMode } from '../src/interaction/lifecycle';
import { replayFrames } from '../src/interaction/replay';
import { conversationFile } from '../src/interaction/share';
import { forgetThinkMarks } from '../src/llm/client';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { startMcpServersFrom, stopMcp } from '../src/mcp';
import { serverAddress, startServer } from '../src/serve';
import * as store from '../src/store/db';
import { onTelemetry } from '../src/telemetry';
import { FakeOpenAI } from './fake-openai';
import {
  BOUND,
  CLAUDE,
  call,
  carriedBy,
  extending,
  GPT,
  LOCAL,
  messagesOf,
  read,
  run,
  type SessionOptions,
  sessionOn,
  thought,
  whole,
  words,
} from './reasoning-session';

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

const session = (o: SessionOptions = {}) => sessionOn({ router, llama }, o);
/** An answer too long to stay through a compaction. */
const LONG = words(6000);
const carried = () => carriedBy(router);
const kept = (messages: readonly Message[]) =>
  messages.filter((m) => typeof (m as StoredMessage).ownReasoning === 'object').length;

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

  it('gets it in a copy of the conversation and after a reopen, whose tool calls keep their ids', async () => {
    const s = await session({ patch: { context: { default: 40_000 } } });
    router.script = [thought('old', read()), { content: LONG }, { content: 'short' }];
    await run(s, 'one');
    await run(s, 'two');
    router.script = [{ content: JSON.stringify({ task: 't', progress: 'p' }) }];
    expect(await s.compact()).toBe('compacted');
    const two = { tool_calls: [...read().tool_calls!, ...read().tool_calls!] };
    router.script = [thought('one', two), thought('two', read()), thought('three', { content: 'done' })];
    await run(s, 'look');
    router.requests = [];
    const reopened = await session({ patch: s.config, saved: s.savedId });
    const copy = forkSession(s, s.conversation.view.messages.length);
    copy.hostedRetryMs = 1;
    for (const next of [s, reopened, copy]) {
      router.script = [{ content: 'ok' }];
      await run(next, 'and?');
    }
    expect(carried()).toEqual(Array.from({ length: 3 }, () => ['one', 'two', 'three']));
    const ids = router.requests.map((r) => JSON.stringify(r.messages).match(/call_\d+/g));
    expect(ids[0]).toEqual(['call_0', 'call_1', 'call_0', 'call_1', 'call_2', 'call_2']);
    expect(ids[1]).toEqual(ids[0]);
    expect(ids[2]).toEqual(ids[0]);
  });

  it('gets it while an MCP server connects, but not once the conversation is opened with its tools', async () => {
    const s = await session();
    router.script = [thought('one', read()), thought('two', { content: 'done' })];
    await run(s, 'go');
    router.requests = [];
    try {
      const script = join(__dirname, 'fixtures', 'fake-mcp.mjs');
      await startMcpServersFrom({ late: { command: process.execPath, args: [script], env: {} } });
      router.script = [thought('three', { content: 'ok' }), thought('four', { content: 'ok' }), { content: 'ok' }];
      await run(s, 'still the same tools');
      const again = await session({ saved: s.savedId });
      await run(again, 'with its tools');
      await run(again, 'and on');
      expect(router.requests.map((r) => JSON.stringify(r.tools).includes('echo'))).toEqual([false, true, true]);
      expect(carried()).toEqual([['one', 'two'], [], ['four']]);
    } finally {
      stopMcp();
    }
  });

  it('gets it through a tool that tool_search finds, which changes none of the tools sent', async () => {
    const s = await session();
    const far = s.tools.find((t) => t.name === 'list_dir')!;
    s.tools.push({ ...far, name: 'far_tool', description: 'Lists a far folder.', tier: 'extra' });
    router.script = [
      thought('one', call('tool_search', { query: 'far folder' })),
      thought('two', call('call_tool', { name: 'far_tool', arguments: { path: '.' } })),
      thought('three', { content: 'done' }),
      { content: 'ok' },
    ];
    await run(s, 'look');
    await run(s, 'and?');
    expect(JSON.stringify(router.requests.at(-1)!.messages)).toContain('far_tool');
    expect(carried()).toEqual([[], ['one'], ['one', 'two'], ['one', 'two', 'three']]);
    expect(extending(router)).toEqual([true, true, true]);
  });

  it('gets an empty list back where a reply had one', async () => {
    const s = await session({ model: 'openrouter/deepseek/deepseek-v4' });
    const plain = [{ type: 'reasoning.text', text: 'hm', format: 'unknown', index: 0 }];
    router.script = [
      { ...read(), reasoningDetails: [plain] },
      { ...read(), reasoningDetails: [[]] },
      { ...read() },
      { content: 'ok' },
    ];
    await run(s, 'go');
    const replies = messagesOf(router.requests.at(-1)!).filter((m) => m.role === 'assistant');
    expect(replies.map((m) => m.reasoning_details)).toEqual([plain, [], undefined]);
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
