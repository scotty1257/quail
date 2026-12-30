import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredMessage } from '../src/agent/request';
import { calledWriteTool, cutIsClean, planRevision, userTurns } from '../src/agent/revise';
import type { AgentEvent, Session } from '../src/agent/session';
import { shellContext } from '../src/attachments';
import type { Fixture } from '../src/bench/fixture';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { reviseConversation } from '../src/interaction/revise';
import { runCommand } from '../src/interaction/slash';
import type { CommandHost } from '../src/interaction/slash/host';
import * as store from '../src/store/db';
import { FakeOllama, held } from './fake-ollama';

/** A front end's `working` with nothing else to hold back: runs the work, then what is to follow it. */
const working: CommandHost['working'] = async (_phase, run, next) => {
  const done = await run(new AbortController().signal);
  next?.(done);
  return done;
};

const user = (content: string): StoredMessage => ({ role: 'user', kind: 'owner', content });
const harness = (content: string): StoredMessage => ({ role: 'user', kind: 'harness', content });
const shellRun = (content: string): StoredMessage => ({ role: 'user', kind: 'shell', content });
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
  harness('[automatic check] npm test failed'),
  said('fixed the test'),
  shellRun('<user_shell command="ls" exit="0">\na.txt\n</user_shell>'),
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
      shellRun(
        '<conversation_summary>\nTask: x\n</conversation_summary>\n\n<user_shell command="ls" exit="0">\n</user_shell>',
      ),
      user('next'),
    ];
    expect(userTurns(kept, 4).map((t) => t.number)).toEqual([5]);
  });
});

describe('planning a revision', () => {
  const s = { messages: THREE, numbering: { turns: 0 } };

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
    const empty = { messages: [], numbering: { turns: 0 } };
    expect(planRevision(empty, { action: 'retry' })).toMatchObject({ ok: false, message: 'Nothing to retry yet.' });
    expect(planRevision(empty, { action: 'edit', text: 'x' })).toMatchObject({
      ok: false,
      reason: 'nothing',
      message: 'There is no message to edit yet. Send one first.',
    });
  });

  it('refuses a message compaction summarised away', () => {
    const kept = [user('<conversation_summary>\nTask: x\n</conversation_summary>\n\nthird question'), said('ok')];
    expect(planRevision({ messages: kept, numbering: { turns: 2 } }, { action: 'edit', turn: 1, text: 'new' })).toEqual(
      {
        ok: false,
        reason: 'compacted',
        message:
          "Message 1 was summarized to save context, so it can't be changed any more. The oldest message still whole is 3.",
      },
    );
    expect(planRevision({ messages: kept, numbering: { turns: 2 } }, { action: 'delete', turn: 3 })).toMatchObject({
      ok: true,
      turn: { number: 3, index: 0 },
    });
  });

  it('fails closed on a conversation whose tool results sit on the far side of the cut', () => {
    const split = [user('one'), called('read_file'), user('two'), result('read_file'), said('done')];
    expect(cutIsClean(split, 2)).toBe(false);
    expect(planRevision({ messages: split, numbering: { turns: 0 } }, { action: 'delete', turn: 2 })).toMatchObject({
      ok: false,
      reason: 'shape',
    });
    // A cut is only ever made at a message the owner typed.
    expect(cutIsClean(THREE, 6)).toBe(false);
    expect(cutIsClean(THREE, 3)).toBe(false);
    expect(cutIsClean(THREE, 2)).toBe(true);
  });
});

describe('whether a stretch of conversation wrote files', () => {
  const declined = (name: string) => result(name, `The user declined this ${name} call. Do not retry it unchanged.`);

  it('counts a write call that ran, whatever it said', () => {
    expect(calledWriteTool([user('go'), called('edit_file'), result('edit_file'), said('done')])).toBe(true);
    expect(calledWriteTool([user('go'), called('write_file'), result('write_file', 'error: disk full')])).toBe(true);
    expect(calledWriteTool([user('go'), called('read_file'), result('read_file')])).toBe(false);
  });

  it('does not count one the owner declined', () => {
    expect(calledWriteTool([user('go'), called('edit_file'), declined('edit_file'), said('ok')])).toBe(false);
    expect(
      calledWriteTool([
        user('go'),
        called('edit_file'),
        declined('edit_file'),
        called('write_file'),
        result('write_file'),
      ]),
    ).toBe(true);
  });

  it('counts one made under another name for the tool (#466)', () => {
    const ran = (as: string, content = 'Edited a.txt.') => `(ran as ${as})\n${content}`;
    for (const [name, content] of [
      ['Write', ran('write_file')],
      ['Edit', ran('edit_file')],
      ['functions.edit_file', 'Edited a.txt.'],
      ['Edit_File', 'Edited a.txt.'],
      // Nothing of what the tool said is left: compacted, or stopped halfway.
      ['Write', '[output removed to free context (151 lines) — call write_file again if you still need it]'],
      ['Write', '[earlier output of Write, compacted from 151 lines — call Write again for the full text]\nIt wrote.'],
      ['Edit', 'Interrupted by the user.'],
    ] as const)
      expect(calledWriteTool([user('go'), called(name), result(name, content)]), `${name}: ${content}`).toBe(true);
    expect(calledWriteTool([user('go'), called('Write')])).toBe(true);
    const wrapped = called('call_tool', { name: 'Edit', arguments: { path: 'a.txt' } });
    expect(calledWriteTool([user('go'), wrapped, result('call_tool', ran('edit_file'))])).toBe(true);
  });

  it('does not count a declined one, another tool, or an MCP tool with such a name (#466)', () => {
    const declinedWrite = result('Write', `(ran as write_file)\n${declined('write_file').content}`);
    expect(calledWriteTool([user('go'), called('Write'), declinedWrite])).toBe(false);
    expect(calledWriteTool([user('go'), called('Read'), result('Read', '(ran as read_file)\n1 | a')])).toBe(false);
    expect(calledWriteTool([user('go'), called('create_file'), result('create_file', '{"id": 7}')])).toBe(false);
  });

  it('pairs each call of a step with its own result', () => {
    const two: Message = {
      role: 'assistant',
      content: '',
      tool_calls: [
        { function: { name: 'edit_file', arguments: {} } },
        { function: { name: 'write_file', arguments: {} } },
      ],
    };
    expect(calledWriteTool([two, declined('edit_file'), declined('write_file')])).toBe(false);
    expect(calledWriteTool([two, declined('edit_file'), result('write_file')])).toBe(true);
    // A call with no result yet is counted: better a sentence too many than a changed file nobody mentioned.
    expect(calledWriteTool([two, declined('edit_file')])).toBe(true);
  });
});

// Git-heavy: about 1s alone, but well past vitest's 5s default when other checks share the machine. A test that
// times out keeps running and scribbles on the shared fake, failing its neighbours too.
describe('cutting a session', { timeout: 20_000 }, () => {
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

  const bytes = (ms: readonly unknown[]) => ms.map((m) => JSON.stringify(m));

  it('keeps the next request a byte-for-byte prefix of the old one up to the cut', async () => {
    const s = await threeTurns();
    const old = fake.requests.at(-1)!;
    const plan = planRevision(s.conversation.view, { action: 'edit', turn: 2, text: 'another question' });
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
    expect(userTurns(s.conversation.view.messages).map((t) => t.text)).toEqual(['first question', 'another question']);
  });

  it('passes quail bench verify’s prefix check after a cut: every request of the regrown conversation extends the last', async () => {
    const { verifyFixture } = await import('../src/bench/verify');
    const { FakeOpenAI } = await import('./fake-openai');
    const { LlamaServerBackend } = await import('../src/llm/llamaserver');
    const s = await threeTurns();
    const plan = planRevision(s.conversation.view, { action: 'edit', turn: 3, text: 'a different third question' });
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
        holdsMoney: false,
        tools: (sent.tools ?? []) as Fixture['tools'],
        messages: [...s.conversation.view.messages],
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
      const plan = planRevision(s.conversation.view, { action: 'delete', turn });
      if (!plan.ok) throw new Error(plan.message);
      s.cutTo(plan.turn.index);
      const calls = s.conversation.view.messages.reduce((n, m) => n + (m.tool_calls?.length ?? 0), 0);
      expect(s.conversation.view.messages.filter((m) => m.role === 'tool')).toHaveLength(calls);
    }
    expect(s.conversation.view.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('rewrites the saved copy, and removes it when nothing is left', async () => {
    const s = await threeTurns();
    expect(store.loadSession(s.id)!.messages).toHaveLength(s.conversation.view.messages.length);
    s.cutTo(userTurns(s.conversation.view.messages)[2].index);
    const saved = store.loadSession(s.id)!;
    expect(bytes(saved.messages)).toEqual(bytes(s.conversation.view.messages));
    expect(userTurns(saved.messages).map((t) => t.text)).toEqual(['first question', 'second question']);
    s.cutTo(0);
    expect(s.conversation.view.messages).toEqual([]);
    expect(store.loadSession(s.id)).toBeUndefined();
    // A new first message saves it again, as a new conversation is saved.
    fake.script = [{ content: 'fresh' }];
    await go(s, 'start over');
    expect(store.loadSession(s.id)!.title).toBe('start over');
  });

  it('keeps the saved row when the first message is about to be sent again (/retry, /edit)', async () => {
    const s = await threeTurns();
    const before = store.listSessions().find((r) => r.id === s.id)!;
    s.cutTo(0, { resending: true });
    expect(store.loadSession(s.id)!.messages).toEqual([]);
    fake.script = [{ content: 'fresh' }];
    await go(s, 'first question, reworded');
    const after = store.listSessions().find((r) => r.id === s.id)!;
    expect(after.created).toBe(before.created);
    expect(after.title).toBe('first question, reworded');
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
    later.cutTo(userTurns(later.conversation.view.messages)[1].index);
    expect(later.title).toBe('first question');
  });

  it('leaves the context count unmeasured until the next reply, and keeps what the conversation has read', async () => {
    const s = await threeTurns();
    s.egress.note('read ~/.ssh/id_rsa');
    expect(s.lastPromptTokens).toBeGreaterThan(0);
    // The count is what the server measured (docs/desktop/helper.md): a cut has no measurement, as /clear has none.
    s.cutTo(userTurns(s.conversation.view.messages)[1].index);
    expect(s.lastPromptTokens).toBe(0);
    expect(s.egress.taint).toBe('read ~/.ssh/id_rsa');
    fake.script = [{ content: 'two, again' }];
    await go(s, 'second question, again');
    expect(s.lastPromptTokens).toBeGreaterThan(0);
  });

  it('drops the plan when a dropped turn wrote it, and keeps one from an earlier turn', async () => {
    const s = await session();
    const plan = { tool_calls: [{ function: { name: 'plan', arguments: { steps: ['a', 'b', 'c'] } } }] };
    fake.script = [plan, { content: 'planned' }, { content: 'two' }];
    await go(s, 'plan it');
    await go(s, 'carry on');
    expect(s.plan).toHaveLength(3);
    s.cutTo(userTurns(s.conversation.view.messages)[1].index);
    expect(s.plan).toHaveLength(3);
    s.cutTo(0);
    expect(s.plan).toEqual([]);
  });

  it('keeps the checkpoints of dropped turns, pointing at the cut so a later /rewind cannot land mid-turn', async () => {
    const s = await threeTurns({ checkpoints: true });
    const cps = { list: await s.history.checkpoints() };
    const turns = userTurns(s.conversation.view.messages);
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
    const stale = (await s.history.checkpoints())[2];
    expect(stale.label).toBe('third question');
    expect(cutIsClean(s.conversation.view.messages, s.conversation.view.indexAt(stale.messageCount)!)).toBe(true);
    expect(store.loadCheckpoints(s.id).map((c) => c.messageCount)).toEqual([0, 2, 2, 2]);
  });

  it('settles the checkpoint when the turn ends, so the turn’s own writes are never taken for someone else’s', async () => {
    const s = await session({ checkpoints: true });
    const write = { tool_calls: [{ function: { name: 'write_file', arguments: { path: 'made.txt', content: 'x' } } }] };
    fake.script = [write, { content: 'made it' }];
    await go(s, 'make a file');
    // No front end called settle(): the turn did, however it was run.
    const plan = await s.history.planRestore((await s.history.checkpoints()).at(-1)!);
    expect(plan.conflicts).toEqual([]);
    expect(plan.changed.map((line) => line.split('\t').at(-1))).toEqual(['made.txt']);
  });

  it('sends the git status again when the message that carried the current one was dropped', async () => {
    const s = await session();
    execFileSync('git', ['init', '-q'], { cwd: s.cwd });
    fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'again' }];
    await go(s, 'first question');
    writeFileSync(join(s.cwd, 'b.txt'), 'new file'); // the status changes between the turns
    await go(s, 'second question');
    expect(s.conversation.view.messages[2].content).toMatch(/<git_status>[\s\S]*b\.txt/);
    s.cutTo(2);
    await go(s, 'second question, again');
    expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/<git_status>[\s\S]*b\.txt/);
  });

  it.each(['retry', 'edit', 'delete'] as const)(
    'sends the git status again once %s has dropped the message that carried it',
    async (action) => {
      const s = await session();
      execFileSync('git', ['init', '-q'], { cwd: s.cwd });
      fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'again' }];
      await go(s, 'first question');
      writeFileSync(join(s.cwd, 'b.txt'), 'new file'); // the status changes between the turns
      await go(s, 'second question');
      expect(s.conversation.view.messages[2].content).toMatch(/<git_status>[\s\S]*b\.txt/);
      // The front end's part: no turn running, and the message a retry or an edit sends is run as the next turn.
      let resent = 'what now?';
      const host = {
        session: () => s,
        busy: () => false,
        notice: () => {},
        resetTranscript: async () => {},
        working,
        submit: async (text: string) => {
          resent = text;
        },
      } as unknown as CommandHost;
      const outcome = await reviseConversation(host, { action, turn: 2, text: 'second question, reworded' });
      expect(outcome.ok).toBe(true);
      expect(s.conversation.view.messages).toHaveLength(2);
      await go(s, resent);
      expect(fake.requests.at(-1)!.messages.at(-1)!.content).toMatch(/<git_status>[\s\S]*b\.txt/);
    },
  );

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

  describe('a /compact that the conversation changes under', () => {
    const isCompaction = (r: { messages: { content: string }[] }) =>
      r.messages.at(-1)!.content.startsWith('[compaction]');
    const facts = JSON.stringify({ task: 'three questions', constraints: [], decisions: [], files: [], progress: '' });
    /** A chat that /compact takes something out of: its last turn is all that fits the small budget it is given. */
    const longChat = async () => {
      const s = await threeTurns();
      await go(s, 'lorem ipsum '.repeat(300));
      return s;
    };

    it('gives up without a summary when messages were cut while the summary was being written', async () => {
      const s = await longChat();
      const { until, release } = held();
      fake.responder = (r) => (isCompaction(r) ? { content: facts, until } : undefined);
      const compacting = s.compact(undefined, { budget: 2000 });
      await vi.waitFor(() => expect(fake.requests.some(isCompaction)).toBe(true));
      s.cutTo(0);
      release();
      expect(await compacting).toBe('changed');
      expect(s.conversation.view.summary).toBe('');
      expect(s.conversation.view.pinned.task).toBe('');
      expect(s.conversation.view.messages).toEqual([]);
      expect(s.conversation.view.numbering.turns).toBe(0);
    });

    it('gives up when a message was added meanwhile', async () => {
      const s = await longChat();
      const count = s.conversation.view.messages.length;
      const { until, release } = held();
      fake.responder = (r) => (isCompaction(r) ? { content: facts, until } : undefined);
      const compacting = s.compact(undefined, { budget: 2000 });
      await vi.waitFor(() => expect(fake.requests.some(isCompaction)).toBe(true));
      s.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'one more' }] });
      release();
      expect(await compacting).toBe('changed');
      expect(s.conversation.view.summary).toBe('');
      expect(s.conversation.view.messages).toHaveLength(count + 1);
    });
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
    async function compacted(patch: Partial<Config> = {}) {
      const s = await session({
        // Sized to the code prompt's fixed part plus a few reads: grow it when that prompt grows.
        context: { default: 6700 },
        watchdog: { requestSec: 0, maxTokens: 1000 },
        compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
        ...patch,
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
      expect(s.conversation.view.numbering.turns).toBe(1);
      expect(
        userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).map((t) => [t.number, t.text]),
      ).toEqual([[2, 'look at a.txt']]);
      expect(planRevision(s.conversation.view, { action: 'delete', turn: 1 })).toMatchObject({
        ok: false,
        reason: 'compacted',
      });
    });

    it('keeps the summary: the saved copy holds it, and the next first message carries it', async () => {
      const s = await compacted();
      const plan = planRevision(s.conversation.view, { action: 'edit', turn: 2, text: 'look at it again' });
      if (!plan.ok) throw new Error(plan.message);
      expect(plan.turn.index).toBe(0);
      s.cutTo(plan.turn.index);
      expect(s.conversation.view.messages).toEqual([]);
      const saved = store.loadSession(s.id)!;
      expect(saved.messages).toEqual([]);
      expect(saved.summary).toContain('Task: read a.txt');
      fake.responder = undefined;
      fake.script = [{ content: 'again' }];
      await go(s, plan.text);
      expect(s.conversation.view.messages[0].content).toMatch(
        /^<conversation_summary>\nTask: read a\.txt[\s\S]*look at it again$/,
      );
      expect(
        userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).map((t) => [t.number, t.text]),
      ).toEqual([[2, 'look at it again']]);
    });

    it('keeps the summary when a ! shell run comes first after the cut: the run carries it, once', async () => {
      const s = await compacted();
      s.cutTo(0);
      // What the terminal's `!` does.
      s.conversation.apply({
        kind: 'append',
        messages: [
          { role: 'user', kind: 'shell', content: shellContext('ls', 'a.txt', 0) },
          { role: 'assistant', content: '(Noted the output of `ls`.)' },
        ],
      });
      s.save();
      expect(s.conversation.view.messages[0].content).toMatch(
        /^<conversation_summary>\nTask: read a\.txt[\s\S]*<user_shell/,
      );
      fake.responder = undefined;
      fake.script = [{ content: 'again' }];
      await go(s, 'what was the task?');
      const carriers = s.conversation.view.messages.filter((m) => m.content.includes('<conversation_summary>'));
      expect(carriers).toHaveLength(1);
      expect(fake.requests.at(-1)!.messages[1].content).toContain('Task: read a.txt');
      expect(
        userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).map((t) => [t.number, t.text]),
      ).toEqual([[2, 'what was the task?']]);
    });

    // A mode switch makes a new session for the same conversation. Its positions (what a checkpoint records) must
    // go on counting the messages compaction took, or /retry and /rewind pick another turn's checkpoint (#203).
    describe.each([
      ['with no mode switch', 'never'],
      ['then /chat and back to /code', 'after'],
      ['after /chat and back to /code', 'before'],
    ] as const)('a turn that writes a file, %s', (_name, switched) => {
      const write = {
        tool_calls: [{ function: { name: 'write_file', arguments: { path: 'made.txt', content: 'x' } } }],
      };
      /** The parts of a front end /retry and /rewind use, around `s`. */
      const hostFor = (s: Session, over: Partial<CommandHost> = {}) =>
        ({
          session: () => s,
          busy: () => false,
          commands: () => [],
          notice: vi.fn(),
          say: vi.fn(),
          pick: async () => undefined,
          confirm: async () => undefined,
          resetTranscript: async () => {},
          working,
          refresh: () => {},
          submit: async () => {},
          ...over,
        }) as unknown as CommandHost;

      async function wroteAFile() {
        const before = await compacted({ checkpoints: true });
        // One compaction is the case; a second in the turn under test would move what is being measured.
        before.config.compaction = { ...before.config.compaction, trigger: 50 };
        // How far positions run ahead of indices; a mode switch hands the conversation over with it.
        const away = before.conversation.view.numbering.away;
        const roundTrip = (from: Session) => {
          const back = switchMode(switchMode(from, 'chat'), 'code');
          back.think = false;
          return back;
        };
        const writer = switched === 'before' ? roundTrip(before) : before;
        fake.script = [write, { content: 'made it' }];
        await go(writer, 'make a file');
        await writer.history.checkpoints();
        const s = switched === 'after' ? roundTrip(writer) : writer;
        const positions = [away, s.conversation.view.numbering.away];
        expect(existsSync(join(s.cwd, 'made.txt'))).toBe(true);
        const turn = userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).at(-1)!;
        expect([turn.number, turn.text]).toEqual([3, 'make a file']);
        return { s, turn, cp: (await s.history.checkpoints()).at(-1)!, positions };
      }

      it('has its checkpoint at its own first message, counted as before', async () => {
        const { s, turn, cp, positions } = await wroteAFile();
        expect(positions[1]).toBe(positions[0]);
        expect(cp.label).toBe('make a file');
        expect(s.conversation.view.indexAt(cp.messageCount)).toBe(turn.index);
      });

      it('/retry takes that file away again and cuts where the turn began', async () => {
        const { s, turn } = await wroteAFile();
        const host = hostFor(s);
        expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: true, turn: 3 });
        expect(host.notice).toHaveBeenCalledWith('Retrying — restored 1 file first.', 'info');
        expect(existsSync(join(s.cwd, 'made.txt'))).toBe(false);
        expect(s.conversation.view.messages).toHaveLength(turn.index);
        // What is left ends with the answer to the turn before, whole.
        expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'done' });
      });

      it('/rewind to that turn takes the file away and cuts where the turn began', async () => {
        const { s, turn, cp } = await wroteAFile();
        const host = hostFor(s, { pick: async () => cp.sha });
        expect(await runCommand(host, '/rewind')).toBe('ran');
        expect(existsSync(join(s.cwd, 'made.txt'))).toBe(false);
        expect(s.conversation.view.messages).toHaveLength(turn.index);
        expect(
          userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).map((t) => t.number),
        ).toEqual([2]);
      });
    });

    // The hub reopens a conversation it closed for being idle, and /resume and `quail -r` open saved ones: the
    // positions checkpoints recorded must still name the same turns there (#211).
    describe('reopened from its saved copy', () => {
      const writes = (path: string, times = 1) => ({
        tool_calls: [{ function: { name: 'write_file', arguments: { path, content: `${path} `.repeat(times) } } }],
      });
      const hostOf = (s: Session, over: Partial<CommandHost> = {}) =>
        ({
          session: () => s,
          busy: () => false,
          commands: () => [],
          notice: vi.fn(),
          say: vi.fn(),
          pick: async () => undefined,
          confirm: async () => undefined,
          resetTranscript: async () => {},
          working,
          refresh: () => {},
          submit: async () => {},
          ...over,
        }) as unknown as CommandHost;
      const on = (s: Session, name: string) => existsSync(join(s.cwd, name));

      /**
       * one.txt, then two.txt, then a turn that is compacted at its start and writes three.txt (or, `third: 'answers'`,
       * only answers); saved and reopened.
       */
      async function reopened(third: 'writes' | 'answers' = 'writes', o: { waitForCheckpoints?: boolean } = {}) {
        const s = await session({
          checkpoints: true,
          context: { default: 6000 },
          watchdog: { requestSec: 0, maxTokens: 1000 },
          compaction: { trigger: 50, target: 0.3, cooldownSteps: 100 },
        });
        // The first turn is long enough that the summary takes it out; the second stays.
        fake.script = [writes('one.txt', 400), { content: 'wrote one' }, writes('two.txt'), { content: 'wrote two' }];
        await go(s, 'write one.txt');
        await go(s, 'write two.txt');
        s.config.compaction = { trigger: 0.01, target: 0.3, cooldownSteps: 100 }; // the next step summarises first
        fake.responder = (r) => (isCompaction(r) ? facts : undefined);
        fake.script = third === 'writes' ? [writes('three.txt'), { content: 'wrote three' }] : [{ content: 'three' }];
        const evs = await go(s, third === 'writes' ? 'write three.txt' : 'say three');
        expect(evs.some((e) => e.type === 'compacted')).toBe(true);
        expect(s.conversation.view.position(0)).toBeGreaterThan(0);
        expect(userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns)).toHaveLength(2); // the second turn and the third
        await s.history.checkpoints();
        const resumed = resumeSession(s, store.loadSession(s.id)!);
        if (o.waitForCheckpoints !== false) await resumed.history.checkpoints();
        expect([resumed.conversation.view.position(0), resumed.conversation.view.position()]).toEqual([
          s.conversation.view.position(0),
          s.conversation.view.position(),
        ]);
        expect(resumed.conversation.view.numbering.turns).toBe(s.conversation.view.numbering.turns);
        return resumed;
      }

      it('/retry puts back only the last turn’s files: none, for a turn that wrote nothing', async () => {
        const s = await reopened('answers');
        const host = hostOf(s);
        expect(await reviseConversation(host, { action: 'retry' })).toMatchObject({ ok: true });
        expect(host.notice).toHaveBeenCalledWith('Retrying.', 'info');
        expect([on(s, 'one.txt'), on(s, 'two.txt')]).toEqual([true, true]);
        expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'wrote two' });
      });

      // A reopened conversation does not know which of the last turn's changes were quail's (#42), so they are asked
      // about: what matters here is that it is the last turn's checkpoint, and only its file, that is compared.
      it('/retry compares the files with the last turn’s checkpoint: only three.txt is in question', async () => {
        const s = await reopened();
        const messages = [...s.conversation.view.messages];
        const refused = await reviseConversation(hostOf(s), { action: 'retry' });
        expect(refused).toMatchObject({ ok: false, reason: 'files' });
        if (!refused.ok)
          expect(refused.message).toMatch(/^Didn't retry: 1 file may hold changes of yours .*\(three\.txt\)/);
        expect([on(s, 'one.txt'), on(s, 'two.txt'), on(s, 'three.txt')]).toEqual([true, true, true]);
        expect(s.conversation.view.messages).toEqual(messages);
      });

      // The saved checkpoints are read back in the background (git checks each one): a Retry or /rewind straight
      // after the reopen must wait for them, or it finds none and puts nothing back.
      it('/retry straight after the reopen waits for the checkpoints, and compares the last turn’s file', async () => {
        const s = await reopened('writes', { waitForCheckpoints: false });
        const refused = await reviseConversation(hostOf(s), { action: 'retry' });
        expect(refused).toMatchObject({ ok: false, reason: 'files' });
        if (!refused.ok) expect(refused.message).toMatch(/\(three\.txt\)/);
        expect(on(s, 'three.txt')).toBe(true);
      });

      // Without them, a delete would find no checkpoint for the turn and say none was taken.
      it('a delete straight after the reopen waits for the checkpoints, and says what it says once they are read', async () => {
        const said = async (waitForCheckpoints: boolean) => {
          const s = await reopened('writes', { waitForCheckpoints });
          const host = hostOf(s);
          expect(await reviseConversation(host, { action: 'delete' })).toMatchObject({ ok: true });
          return vi.mocked(host.notice).mock.calls;
        };
        const settled = await said(true);
        expect(settled).toEqual([[expect.not.stringMatching(/No checkpoint was taken/), 'ok']]);
        expect(await said(false)).toEqual(settled);
      });

      it('/rewind straight after the reopen offers the checkpoints it had', async () => {
        const s = await reopened('writes', { waitForCheckpoints: false });
        const pick = vi.fn(async () => undefined);
        expect(await runCommand(hostOf(s, { pick }), '/rewind')).toBe('ran');
        expect(pick).toHaveBeenCalledWith(
          expect.objectContaining({
            items: expect.arrayContaining([expect.objectContaining({ label: 'write three.txt' })]),
          }),
        );
      });

      it('/rewind to the last turn puts back only its file and cuts where that turn began', async () => {
        const s = await reopened();
        const cp = (await s.history.checkpoints()).at(-1)!;
        expect(cp.label).toBe('write three.txt');
        const turn = userTurns(s.conversation.view.messages, s.conversation.view.numbering.turns).at(-1)!;
        expect(turn.text).toBe('write three.txt');
        const confirm = vi.fn(async () => 'overwrite');
        expect(await runCommand(hostOf(s, { pick: async () => cp.sha, confirm }), '/rewind')).toBe('ran');
        expect(confirm).toHaveBeenCalledWith(
          expect.objectContaining({ title: expect.stringMatching(/would delete 1 file that may be yours$/) }),
        );
        expect([on(s, 'one.txt'), on(s, 'two.txt'), on(s, 'three.txt')]).toEqual([true, true, false]);
        expect(s.conversation.view.messages).toHaveLength(turn.index);
        expect(s.conversation.view.messages.at(-1)).toMatchObject({ role: 'assistant', content: 'wrote two' });
      });

      it('saved before the count was kept and never summarised, its positions are known', async () => {
        const s = await session({ checkpoints: true });
        fake.script = [writes('one.txt'), { content: 'wrote one' }];
        await go(s, 'write one.txt');
        store.getDb().prepare('UPDATE sessions SET compacted = NULL WHERE id = ?').run(s.id);
        const old = resumeSession(s, store.loadSession(s.id)!);
        expect(old.conversation.view.numbering.known).toBe(true);
        expect([old.conversation.view.position(0), old.conversation.view.numbering.turns]).toEqual([0, 0]);
      });

      it('saved before the count was kept, /retry and /rewind refuse rather than guess', async () => {
        const s = await session({ checkpoints: true });
        fake.script = [writes('one.txt'), { content: 'wrote one' }];
        await go(s, 'write one.txt');
        await s.history.checkpoints();
        // As an older quail saved a conversation it had compacted: a summary, and no count.
        store.getDb().prepare('UPDATE sessions SET compacted = NULL, summary = ? WHERE id = ?').run('Task: x', s.id);
        const old = resumeSession(s, store.loadSession(s.id)!);
        await old.history.checkpoints();
        const host = hostOf(old, { pick: vi.fn(async () => (await old.history.checkpoints())[0].sha) });
        const messages = [...old.conversation.view.messages];
        const refused = await reviseConversation(host, { action: 'retry' });
        expect(refused).toMatchObject({ ok: false, reason: 'files' });
        if (!refused.ok) expect(refused.message).toMatch(/summarized.*before.*\/edit/);
        expect(await runCommand(host, '/rewind')).toBe('ran');
        expect(host.pick).not.toHaveBeenCalled();
        expect(host.notice).toHaveBeenCalledWith(expect.stringMatching(/summarized/), 'warn');
        expect(old.conversation.view.messages).toEqual(messages);
        expect(on(old, 'one.txt')).toBe(true);
      });
      describe('one saved compacted by an older quail, whose positions are unknown', () => {
        /** A code conversation whose turn wrote one.txt, saved as an older quail saved one it had compacted. */
        async function old() {
          const s = await session({ checkpoints: true });
          fake.script = [writes('one.txt'), { content: 'wrote one' }];
          await go(s, 'write one.txt');
          await s.history.checkpoints();
          store.getDb().prepare('UPDATE sessions SET compacted = NULL, summary = ? WHERE id = ?').run('Task: x', s.id);
          const back = resumeSession(s, store.loadSession(s.id)!);
          await back.history.checkpoints();
          expect(back.conversation.view.numbering.known).toBe(false);
          return back;
        }
        const savedCount = (id: string) =>
          (store.getDb().prepare('SELECT compacted FROM sessions WHERE id = ?').get(id) as { compacted: string | null })
            .compacted;

        // Saving 0 would claim positions it can't vouch for, and the next reopen would believe it.
        it('stays unknown however often it is saved and opened again', async () => {
          const first = await old();
          first.save();
          expect(savedCount(first.id)).toBeNull();
          const second = resumeSession(first, store.loadSession(first.id)!);
          expect(second.conversation.view.numbering.known).toBe(false);
          second.save();
          expect(resumeSession(second, store.loadSession(second.id)!).conversation.view.numbering.known).toBe(false);
        });

        it('stays unknown in another mode, which carries the same conversation on', async () => {
          const s = await old();
          const chat = switchMode(s, 'chat');
          expect(chat.conversation.view.numbering.known).toBe(false);
          expect(switchMode(chat, 'code').conversation.view.numbering.known).toBe(false);
        });

        it('is known again after /clear: a new conversation starts counting from its first message', async () => {
          const s = await old();
          s.clear();
          expect(s.conversation.view.numbering.known).toBe(true);
          s.conversation.apply({ kind: 'append', messages: [user('a'), said('b')] });
          s.save();
          expect(JSON.parse(savedCount(s.id)!)).toEqual({ away: 0, turns: 0 });
        });

        it('a delete says /rewind cannot put the files back, and why', async () => {
          const s = await old();
          const host = hostOf(s);
          expect(await reviseConversation(host, { action: 'delete' })).toMatchObject({ ok: true });
          expect(host.notice).toHaveBeenCalledWith(
            'Deleted message 1. The files that turn changed are as it left them. /rewind cannot put them back in a conversation summarized by an older quail.',
            'ok',
          );
        });
      });

      // An older quail that dropped the oldest turns to make room kept no summary: its checkpoints then name positions
      // past the end of what was saved.
      it('saved before the count was kept, with checkpoints past its end, its positions are unknown', async () => {
        const s = await session({ checkpoints: true });
        fake.script = [writes('one.txt'), { content: 'wrote one' }, { content: 'two' }];
        await go(s, 'write one.txt');
        await go(s, 'say two');
        await s.history.checkpoints();
        // The first turn (four messages) dropped: the second turn's checkpoint, at 4, is past the two that are left.
        const kept = s.conversation.view.messages.slice(-2);
        store.saveSession({ id: s.id, mode: 'code', model: 'small', title: null, cwd: s.cwd }, kept, '', {
          checkpoints: s.history.saved,
        });
        store.getDb().prepare('UPDATE sessions SET compacted = NULL WHERE id = ?').run(s.id);
        expect((await s.history.checkpoints()).some((cp) => cp.messageCount > kept.length)).toBe(true);
        const back = resumeSession(s, store.loadSession(s.id)!);
        expect(back.conversation.view.numbering.known).toBe(false);
        await back.history.checkpoints();
        expect(await reviseConversation(hostOf(back), { action: 'retry' })).toMatchObject({
          ok: false,
          reason: 'files',
        });
      });

      // A row saved before /clear started the checkpoints over (#215) holds those of the conversation before it, at
      // positions a shorter new one never reaches: only the newest checkpoint speaks for the conversation that was saved.
      it('saved before the count was kept, continued after /clear for fewer messages, its positions are known', async () => {
        const s = await session({ checkpoints: true });
        fake.script = [writes('one.txt'), { content: 'wrote one' }, { content: 'two' }, { content: 'three' }];
        await go(s, 'write one.txt');
        await go(s, 'say two');
        await go(s, 'say three');
        const before = structuredClone(await s.history.checkpoints());
        s.clear();
        fake.script = [{ content: 'four' }];
        await go(s, 'say four');
        // What an older quail saved: the cleared conversation's checkpoints, then the new one's.
        const stale = [...before, ...(await s.history.checkpoints())];
        store.saveSession(
          { id: s.id, mode: 'code', model: 'small', title: null, cwd: s.cwd },
          s.conversation.view.saved.messages,
          '',
          { checkpoints: stale },
        );
        expect(stale.some((cp) => cp.messageCount > s.conversation.view.messages.length)).toBe(true);
        store.getDb().prepare('UPDATE sessions SET compacted = NULL WHERE id = ?').run(s.id);
        const back = resumeSession(s, store.loadSession(s.id)!);
        expect(back.conversation.view.numbering.known).toBe(true);
        await back.history.checkpoints();
        fake.script = [{ content: 'four again' }];
        expect(await reviseConversation(hostOf(back), { action: 'retry' })).toMatchObject({ ok: true });
      });
    });

    it('saving without the count keeps the one the conversation has', () => {
      const id = `kept-${Date.now()}`;
      const row = { id, mode: 'code', model: 'small', title: null, cwd: tmpdir() };
      store.saveSession(row, [user('a'), said('b')], '', { compacted: { away: 4, turns: 1 } });
      store.saveSession(row, [user('a'), said('b'), user('c')], '');
      expect(store.loadSession(id)!.compacted).toEqual({ away: 4, turns: 1 });
    });

    it('a resumed conversation that was emptied still carries its summary', async () => {
      const s = await compacted();
      s.cutTo(0);
      const saved = store.loadSession(s.id)!;
      const { createSession } = await import('../src/modes');
      const resumed = createSession({
        config: s.config,
        mode: 'code',
        cwd: s.cwd,
        model: 'small',
        id: saved.id,
        messages: saved.messages,
        summary: saved.summary,
        pinned: saved.pinned,
      });
      resumed.think = false;
      fake.responder = undefined;
      fake.script = [{ content: 'again' }];
      await go(resumed, 'what was the task?');
      expect(resumed.conversation.view.messages[0].content).toMatch(/^<conversation_summary>\nTask: read a\.txt/);
    });
  });
});
