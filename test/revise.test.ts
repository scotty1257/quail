import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { cutIsClean, planRevision, userTurns } from '../src/agent/revise';
import type { AgentEvent, Session } from '../src/agent/session';
import type { Fixture } from '../src/bench/fixture';
import { type Config, DEFAULTS } from '../src/config';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

const user = (content: string): Message => ({ role: 'user', content });
const said = (content: string): Message => ({ role: 'assistant', content });
const called = (name: string, args: Record<string, unknown> = {}): Message => ({
  role: 'assistant',
  content: '',
  tool_calls: [{ function: { name, arguments: args } }],
});
const result = (tool_name: string, content = 'ok'): Message => ({ role: 'tool', content, tool_name });

/** Three turns: a plain one, one with a tool call and an automatic check, and a plain one after a `!` shell run. */
const THREE: Message[] = [
  user('<context>\nCurrent time: noon\n</context>\n\nfirst question'),
  said('first answer'),
  user('edit the file'),
  called('edit_file', { path: 'a.txt' }),
  result('edit_file'),
  said('edited'),
  user('[automatic check] npm test failed'),
  said('fixed the test'),
  user('<user_shell command="ls" exit="0">\na.txt\n</user_shell>'),
  user('third question'),
  said('third answer'),
];

describe('the owner’s messages, numbered', () => {
  it('counts only what the owner typed: not harness messages, not ! shell runs', () => {
    expect(userTurns(THREE).map((t) => [t.number, t.index, t.text])).toEqual([
      [1, 0, 'first question'],
      [2, 2, 'edit the file'],
      [3, 9, 'third question'],
    ]);
  });

  it('keeps the numbers of the messages still there after a compaction took the first two', () => {
    const kept = [user('<conversation_summary>\nTask: x\n</conversation_summary>\n\nthird question'), said('ok')];
    expect(userTurns(kept, 2).map((t) => [t.number, t.text])).toEqual([[3, 'third question']]);
  });

  it('does not take a shell run that carries the summary for a typed message', () => {
    const kept = [
      user(
        '<conversation_summary>\nTask: x\n</conversation_summary>\n\n<user_shell command="ls" exit="0">\n</user_shell>',
      ),
      user('next'),
    ];
    expect(userTurns(kept, 4).map((t) => t.number)).toEqual([5]);
  });
});

describe('planning a revision', () => {
  const s = { messages: THREE, compactedTurns: 0 };

  it('cuts at the first, a middle and the last message, counting the messages that go with it', () => {
    const at = (turn: number) => planRevision(s, { action: 'delete', turn });
    expect(at(1)).toMatchObject({ ok: true, turn: { number: 1, index: 0 }, later: 2 });
    expect(at(2)).toMatchObject({ ok: true, turn: { number: 2, index: 2 }, later: 1 });
    expect(at(3)).toMatchObject({ ok: true, turn: { number: 3, index: 9 }, later: 0 });
  });

  it('defaults to the last message, and an edit carries the new text trimmed', () => {
    expect(planRevision(s, { action: 'delete' })).toMatchObject({ ok: true, turn: { number: 3 } });
    expect(planRevision(s, { action: 'edit', turn: 2, text: '  write it instead \n' })).toMatchObject({
      ok: true,
      text: 'write it instead',
      turn: { number: 2 },
    });
    expect(planRevision(s, { action: 'retry' })).toMatchObject({ ok: true, text: 'third question' });
  });

  it('refuses a number that names no message, saying which there are', () => {
    for (const turn of [0, 4, 99, 1.5, -1, Number.NaN]) {
      expect(planRevision(s, { action: 'delete', turn })).toEqual({
        ok: false,
        reason: 'unknown',
        message: `There is no message ${turn}. This conversation has messages 1 to 3.`,
      });
    }
  });

  it('refuses an empty edit', () => {
    for (const text of [undefined, '', '  \n ']) {
      expect(planRevision(s, { action: 'edit', turn: 2, text })).toEqual({
        ok: false,
        reason: 'empty',
        message: "An empty message can't be sent. Type the new text, then send it again.",
      });
    }
  });

  it('retries only the last message', () => {
    expect(planRevision(s, { action: 'retry', turn: 2 })).toEqual({
      ok: false,
      reason: 'notLast',
      message: 'Only the last message can be retried. Edit message 2 to run it again from there.',
    });
  });

  it('says there is nothing yet in an empty conversation', () => {
    const empty = { messages: [], compactedTurns: 0 };
    expect(planRevision(empty, { action: 'retry' })).toMatchObject({ ok: false, message: 'Nothing to retry yet' });
    expect(planRevision(empty, { action: 'edit', text: 'x' })).toMatchObject({
      ok: false,
      reason: 'nothing',
      message: 'There is no message to edit yet. Send one first.',
    });
  });

  it('refuses a message compaction summarised away', () => {
    const kept = [user('<conversation_summary>\nTask: x\n</conversation_summary>\n\nthird question'), said('ok')];
    expect(planRevision({ messages: kept, compactedTurns: 2 }, { action: 'edit', turn: 1, text: 'new' })).toEqual({
      ok: false,
      reason: 'compacted',
      message:
        "Message 1 was summarised to save context, so it can't be changed any more. The oldest message still whole is 3.",
    });
    expect(planRevision({ messages: kept, compactedTurns: 2 }, { action: 'delete', turn: 3 })).toMatchObject({
      ok: true,
      turn: { number: 3, index: 0 },
    });
  });

  it('fails closed on a conversation whose tool results sit on the far side of the cut', () => {
    const split = [user('one'), called('read_file'), user('two'), result('read_file'), said('done')];
    expect(cutIsClean(split, 2)).toBe(false);
    expect(planRevision({ messages: split, compactedTurns: 0 }, { action: 'delete', turn: 2 })).toMatchObject({
      ok: false,
      reason: 'shape',
    });
    // A cut is only ever made at a message the owner typed.
    expect(cutIsClean(THREE, 6)).toBe(false);
    expect(cutIsClean(THREE, 3)).toBe(false);
    expect(cutIsClean(THREE, 2)).toBe(true);
  });
});

describe('cutting a session', () => {
  const fake = new FakeOllama();
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-revise-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
  });
  afterAll(() => fake.close());
  beforeEach(() => fake.reset());

  async function session(patch: Partial<Config> = {}) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-revise-proj-'));
    writeFileSync(join(cwd, 'a.txt'), 'hello');
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      ...patch,
      models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
    };
    const s = createSession({ config, mode: 'code', cwd, model: 'small' });
    s.think = false;
    return s;
  }

  async function go(s: Session, text: string) {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  }

  const read = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] };

  /** Three turns, the second with a tool call. */
  async function threeTurns(patch: Partial<Config> = {}) {
    const s = await session(patch);
    fake.script = [{ content: 'one' }, read, { content: 'two' }, { content: 'three' }];
    await go(s, 'first question');
    await go(s, 'second question');
    await go(s, 'third question');
    return s;
  }

  const bytes = (ms: unknown[]) => ms.map((m) => JSON.stringify(m));

  it('keeps the next request a byte-for-byte prefix of the old one up to the cut', async () => {
    const s = await threeTurns();
    const old = fake.requests.at(-1)!;
    const plan = planRevision(s, { action: 'edit', turn: 2, text: 'another question' });
    if (!plan.ok) throw new Error(plan.message);
    s.cutTo(plan.turn.index);
    fake.script = [{ content: 'again' }];
    await go(s, plan.text);
    const next = fake.requests.at(-1)!;
    // The system message, then the conversation up to the cut: every one of those the server has already read.
    const shared = 1 + plan.turn.index;
    expect(shared).toBe(3);
    expect(bytes(next.messages.slice(0, shared))).toEqual(bytes(old.messages.slice(0, shared)));
    expect(JSON.stringify(next.tools)).toBe(JSON.stringify(old.tools));
    expect(next.messages).toHaveLength(shared + 1);
    expect(next.messages.at(-1)!.content).toContain('another question');
    expect(userTurns(s.messages).map((t) => t.text)).toEqual(['first question', 'another question']);
  });

  it('passes quail bench verify’s prefix check after a cut: every request of the regrown conversation extends the last', async () => {
    const { verifyFixture } = await import('../src/bench/verify');
    const { FakeOpenAI } = await import('./fake-openai');
    const { LlamaServerBackend } = await import('../src/llm/llamaserver');
    const s = await threeTurns();
    const plan = planRevision(s, { action: 'edit', turn: 3, text: 'a different third question' });
    if (!plan.ok) throw new Error(plan.message);
    s.cutTo(plan.turn.index);
    fake.script = [read, { content: 'again' }];
    await go(s, plan.text);
    const sent = fake.requests.at(-1)!;
    const server = await new FakeOpenAI('llama').start();
    try {
      const backend = new LlamaServerBackend({
        provider: 'l',
        kind: 'llama-server',
        id: 'm',
        baseUrl: `${server.base}/v1`,
        apiKey: undefined,
        keyHint: '',
        headers: {},
        body: {},
      });
      const fixture = {
        version: 1 as const,
        id: 'after-a-cut',
        source: 'session:test',
        mode: 'code' as const,
        system: sent.messages[0].content,
        tools: (sent.tools ?? []) as Fixture['tools'],
        messages: s.messages,
      };
      const seams = await verifyFixture(backend, fixture, { model: 'm', replayThinking: true });
      // one, the read, two, then the new turn's read and its answer: four seams between five requests.
      expect(seams).toHaveLength(4);
      expect(seams.filter((r) => !r.ok)).toEqual([]);
    } finally {
      server.close();
    }
  });

  it('never splits a tool call from its result, wherever the cut is', async () => {
    const s = await threeTurns();
    for (const turn of [3, 2]) {
      const plan = planRevision(s, { action: 'delete', turn });
      if (!plan.ok) throw new Error(plan.message);
      s.cutTo(plan.turn.index);
      const calls = s.messages.reduce((n, m) => n + (m.tool_calls?.length ?? 0), 0);
      expect(s.messages.filter((m) => m.role === 'tool')).toHaveLength(calls);
    }
    expect(s.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('rewrites the saved copy, and removes it when nothing is left', async () => {
    const s = await threeTurns();
    expect(store.loadSession(s.id)!.messages).toHaveLength(s.messages.length);
    s.cutTo(userTurns(s.messages)[2].index);
    const saved = store.loadSession(s.id)!;
    expect(bytes(saved.messages)).toEqual(bytes(s.messages));
    expect(userTurns(saved.messages).map((t) => t.text)).toEqual(['first question', 'second question']);
    s.cutTo(0);
    expect(s.messages).toEqual([]);
    expect(store.loadSession(s.id)).toBeUndefined();
    // A new first message saves it again, as a new conversation is saved.
    fake.script = [{ content: 'fresh' }];
    await go(s, 'start over');
    expect(store.loadSession(s.id)!.title).toBe('start over');
  });

  it('takes the title again when it came from a dropped first message, and keeps one from /rename', async () => {
    const s = await threeTurns();
    expect(s.title).toBe('first question');
    s.cutTo(0);
    expect(s.title).toBeNull();
    fake.script = [{ content: 'ok' }];
    await go(s, 'a better first question');
    expect(s.title).toBe('a better first question');
    expect(store.loadSession(s.id)!.title).toBe('a better first question');

    const named = await threeTurns();
    named.title = 'My own name';
    named.cutTo(0);
    expect(named.title).toBe('My own name');
    // Cutting later than the first message leaves a derived title alone.
    const later = await threeTurns();
    later.cutTo(userTurns(later.messages)[1].index);
    expect(later.title).toBe('first question');
  });

  it('estimates the context from what is left, and keeps what the conversation has read', async () => {
    const s = await threeTurns();
    s.egress.note('read ~/.ssh/id_rsa');
    const before = s.lastPromptTokens;
    expect(before).toBeGreaterThan(0);
    s.cutTo(userTurns(s.messages)[1].index);
    expect(s.lastPromptTokens).toBeGreaterThan(0);
    expect(s.lastPromptTokens).toBeLessThan(before);
    expect(s.egress.taint).toBe('read ~/.ssh/id_rsa');
    s.cutTo(0);
    expect(s.lastPromptTokens).toBe(0);
  });

  it('drops the plan when a dropped turn wrote it, and keeps one from an earlier turn', async () => {
    const s = await session();
    const plan = { tool_calls: [{ function: { name: 'plan', arguments: { steps: ['a', 'b', 'c'] } } }] };
    fake.script = [plan, { content: 'planned' }, { content: 'two' }];
    await go(s, 'plan it');
    await go(s, 'carry on');
    expect(s.plan).toHaveLength(3);
    s.cutTo(userTurns(s.messages)[1].index);
    expect(s.plan).toHaveLength(3);
    s.cutTo(0);
    expect(s.plan).toEqual([]);
  });

  it('keeps the checkpoints of dropped turns, pointing at the cut so a later /rewind cannot land mid-turn', async () => {
    const s = await threeTurns({ checkpoints: true });
    const cps = s.checkpoints!;
    await cps.idle();
    const turns = userTurns(s.messages);
    expect(cps.list.map((c) => [c.label, c.messageCount])).toEqual(turns.map((t) => [t.text, t.index]));
    s.cutTo(turns[1].index);
    expect(cps.list.map((c) => [c.label, c.messageCount])).toEqual([
      ['first question', 0],
      ['second question', 2],
      ['third question', 2],
    ]);
    // The conversation grows again: the stale checkpoint still names a turn boundary, never the middle of a turn.
    fake.script = [read, { content: 'new two' }];
    await go(s, 'second question, again');
    await cps.idle();
    const stale = cps.list[2];
    expect(stale.label).toBe('third question');
    expect(cutIsClean(s.messages, s.indexAt(stale.messageCount)!)).toBe(true);
    expect(store.loadCheckpoints(s.id).map((c) => c.messageCount)).toEqual([0, 2, 2, 2]);
  });

  it('writes the reminder again when the message that carried it was dropped', async () => {
    const s = await session();
    s.planMode = true;
    fake.script = [{ content: 'It is a text file.' }, { content: 'Still a text file.' }];
    await go(s, 'what is a.txt?');
    expect(fake.requests[0].messages.at(-1)!.content).toMatch(/<reminder>\nPLAN MODE/);
    s.cutTo(0);
    await go(s, 'what is in a.txt?');
    expect(fake.requests[1].messages.at(-1)!.content).toMatch(/what is in a\.txt\?\n\n<reminder>\nPLAN MODE/);
  });

  describe('after a compaction', () => {
    const facts = {
      content: JSON.stringify({
        task: 'read a.txt',
        constraints: ['be brief'],
        decisions: [],
        files: [],
        progress: '',
      }),
    };
    const isCompaction = (r: { messages: { content: string }[] }) =>
      r.messages.at(-1)!.content.startsWith('[compaction]');
    const grep = (p: string) => ({ tool_calls: [{ function: { name: 'grep', arguments: { pattern: p } } }] });

    /** One turn, then a long second turn that compaction cuts the first one out of. */
    async function compacted() {
      const s = await session({
        context: { default: 6000 },
        watchdog: { requestSec: 0, maxTokens: 1000 },
        compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
      });
      writeFileSync(join(s.cwd, 'a.txt'), 'lorem ipsum dolor sit amet '.repeat(300));
      fake.script = [{ content: 'ok' }];
      await go(s, 'please keep answers short');
      fake.responder = (r) => (isCompaction(r) ? facts : undefined);
      fake.script = [read, grep('lorem'), grep('ipsum'), grep('dolor'), grep('amet'), { content: 'done' }];
      const evs = await go(s, 'look at a.txt');
      expect(evs.some((e) => e.type === 'compacted')).toBe(true);
      return s;
    }

    it('numbers the messages as before, and refuses the one that was summarised', async () => {
      const s = await compacted();
      expect(s.compactedTurns).toBe(1);
      expect(userTurns(s.messages, s.compactedTurns).map((t) => [t.number, t.text])).toEqual([[2, 'look at a.txt']]);
      expect(planRevision(s, { action: 'delete', turn: 1 })).toMatchObject({ ok: false, reason: 'compacted' });
    });

    it('keeps the summary: the saved copy holds it, and the next first message carries it', async () => {
      const s = await compacted();
      const plan = planRevision(s, { action: 'edit', turn: 2, text: 'look at it again' });
      if (!plan.ok) throw new Error(plan.message);
      expect(plan.turn.index).toBe(0);
      s.cutTo(plan.turn.index);
      expect(s.messages).toEqual([]);
      const saved = store.loadSession(s.id)!;
      expect(saved.messages).toEqual([]);
      expect(saved.summary).toContain('Task: read a.txt');
      fake.responder = undefined;
      fake.script = [{ content: 'again' }];
      await go(s, plan.text);
      expect(s.messages[0].content).toMatch(/^<conversation_summary>\nTask: read a\.txt[\s\S]*look at it again$/);
      expect(userTurns(s.messages, s.compactedTurns).map((t) => [t.number, t.text])).toEqual([[2, 'look at it again']]);
    });
  });
});
