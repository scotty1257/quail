import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compactNotice, mergePinned, parsePinned, renderPinned } from '../src/agent/compaction';
import type { AgentEvent } from '../src/agent/session';
import { isCompacted } from '../src/agent/storedcall';
import { shellContext } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { onTelemetry, type TelemetryRecord } from '../src/telemetry';
import { FakeOllama } from './fake-ollama';
import { digestIds, digestReply, isDigestRequest, isDroppedTurnsRequest } from './side-requests';

describe('pinned facts', () => {
  it('parses the model’s JSON, even fenced, and merges with what was pinned', () => {
    const a = parsePinned(
      '```json\n{"task":"add login","constraints":["use bcrypt"],"decisions":["JWT in cookies"],"files":[{"path":"auth.ts","note":"new"}],"progress":"half"}\n```',
    )!;
    expect(a.task).toBe('add login');
    const b = parsePinned(
      '{"task":"","constraints":["Use bcrypt","no new deps"],"decisions":[],"files":[{"path":"auth.ts","note":"tests added"}],"progress":"done"}',
    )!;
    const m = mergePinned(a, b);
    expect(m).toEqual({
      task: 'add login',
      constraints: ['use bcrypt', 'no new deps'],
      decisions: ['JWT in cookies'],
      files: [{ path: 'auth.ts', note: 'tests added' }],
      progress: 'done',
    });
    expect(renderPinned(m)).toMatch(
      /^Task: add login\nConstraints:\n- use bcrypt\n- no new deps\nDecisions:\n- JWT in cookies\nFiles:\n- auth.ts — tests added\nProgress: done$/,
    );
    expect(parsePinned('not json')).toBeUndefined();
  });
});

describe('compaction in the loop', () => {
  const fake = new FakeOllama();
  let records: TelemetryRecord[] = [];
  let off: () => void;
  beforeAll(async () => {
    process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-cmp-'));
    process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
    await fake.start();
    off = onTelemetry((r) => records.push(r));
  });
  afterAll(() => {
    off();
    fake.close();
  });
  beforeEach(() => {
    fake.reset();
    records = [];
  });

  const facts = (task: string, constraint: string) => ({
    content: JSON.stringify({
      task,
      constraints: [constraint],
      decisions: [],
      files: [{ path: 'big.txt', note: 'read' }],
      progress: 'reading',
    }),
  });
  const isCompaction = (r: { messages: { content: string }[] }) =>
    r.messages.at(-1)!.content.startsWith('[compaction]');

  async function session(patch: Partial<Config> = {}) {
    const { createSession } = await import('../src/modes');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-cmp-proj-'));
    writeFileSync(join(cwd, 'big.txt'), 'lorem ipsum dolor sit amet '.repeat(300));
    const config: Config = {
      ...structuredClone(DEFAULTS),
      host: fake.host,
      grounding: 'off',
      checkpoints: false,
      // Sized to the code prompt's fixed part plus a few reads of big.txt: grow it when that prompt grows.
      context: { default: 6700 },
      watchdog: { requestSec: 0, maxTokens: 1000 },
      compaction: { trigger: 0.5, target: 0.3, cooldownSteps: 3 },
      checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
      models: { ...DEFAULTS.models, code: 'small', fast: 'small' },
      // The repeated reads escalate; a handover to the default heavy model doesn't fit this window, so none happens.
      escalation: 'handover',
      ...patch,
    };
    // Without the browser tool, which only a Mac has: the prompt has to fill the window alike on every machine.
    const s = createSession({ config, mode: 'code', cwd, model: 'small', browser: false });
    s.think = false;
    return s;
  }
  const go = async (s: Awaited<ReturnType<typeof session>>, text: string) => {
    const evs: AgentEvent[] = [];
    for await (const e of s.run(text, { signal: new AbortController().signal, approve: async () => 'yes' }))
      evs.push(e);
    return evs;
  };
  /** Room for a turn that reads four 3,000-character files, so nothing is compacted before the test asks for it. */
  const fourReads: Partial<Config> = { context: { default: 7600 } };
  const read = { tool_calls: [{ function: { name: 'read_file', arguments: { path: 'big.txt' } } }] };
  const grep = (p: string) => ({ tool_calls: [{ function: { name: 'grep', arguments: { pattern: p } } }] });

  it('summarizes as a continuation, pins the facts, and keeps the prefix stable afterwards', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }];
    await go(s, 'please keep answers short');
    fake.responder = (r) => (isCompaction(r) ? facts('summarize big.txt', 'keep answers short') : undefined);
    // A long tool chain pushes the context past the trigger.
    fake.script = [read, grep('lorem'), grep('ipsum'), grep('dolor'), grep('amet'), { content: 'done' }];
    const evs = await go(s, 'look at big.txt');
    expect(evs.some((e) => e.type === 'compacted')).toBe(true);
    const at = fake.requests.findIndex(isCompaction);
    expect(at).toBeGreaterThan(0);
    const cmp = fake.requests[at];
    // A continuation: everything before the instruction is the previous request, byte for byte.
    const prev = fake.requests[at - 1].messages.map((m) => JSON.stringify(m));
    expect(cmp.messages.slice(0, prev.length).map((m) => JSON.stringify(m))).toEqual(
      prev.slice(0, cmp.messages.length - 1).length === prev.length ? prev : prev,
    );
    expect(cmp.model).toBe('small');
    expect(cmp.think).toBe(false);
    expect(cmp.format).toBeTruthy();
    expect(cmp.options?.num_ctx).toBe(fake.requests[0].options?.num_ctx);
    expect(records.find((r) => r.stepType === 'compaction')).toBeTruthy();
    // Pinned facts lead the kept history; the system prompt is untouched.
    expect(s.conversation.view.messages[0].content).toMatch(
      /^<conversation_summary>\nTask: summarize big\.txt\nConstraints:\n- keep answers short/,
    );
    expect(fake.requests.at(-1)!.messages[0].content).toBe(fake.requests[0].messages[0].content);
    // After the compaction, requests extend each other again.
    const after = records.filter((r) => r.stepType !== 'compaction').slice(-1)[0];
    expect(after.prefixBreak).toBeUndefined();
  });

  it('has nothing to compact in a chat that fits, and leaves it as it is without asking the model', async () => {
    const s = await session();
    fake.script = [{ content: 'ok' }, { content: 'about 60 km/h' }];
    await go(s, 'please keep answers short');
    await go(s, 'how fast is a quail?');
    const { messages } = s.conversation.view;
    const asked = fake.requests.length;
    fake.responder = (r) => (isCompaction(r) ? facts('answer questions', 'keep answers short') : undefined);
    expect(s.nothingToCompact).toBe(true);
    expect(await s.compact()).toBe('nothing');
    expect(compactNotice('nothing').text).toBe('Nothing to compact yet');
    expect(fake.requests).toHaveLength(asked);
    expect(s.conversation.view.messages).toEqual(messages);
  });

  it("leaves the tool outcomes to the model's next step, not the compaction request", async () => {
    const s = await session();
    fake.responder = (r) =>
      isCompaction(r) ? facts('summarize big.txt', 'none') : isDigestRequest(r) ? digestReply(r) : undefined;
    fake.script = [read, grep('lorem'), grep('ipsum'), grep('dolor'), grep('amet'), { content: 'done' }];
    const evs = await go(s, 'look at big.txt');
    expect(evs.some((e) => e.type === 'compacted')).toBe(true);
    expect(records.filter((r) => r.stepType === 'compaction').every((r) => r.tools === undefined)).toBe(true);
    const steps = records.filter((r) => r.stepType === 'tool');
    expect(steps.length).toBe(5);
    for (const r of steps) expect(r.tools).toHaveLength(1);
  });

  it('never fires twice within the cooldown, and pinned facts survive a second compaction', async () => {
    const s = await session();
    let n = 0;
    fake.responder = (r) =>
      isCompaction(r) ? (n++ === 0 ? facts('first task', 'rule one') : facts('', 'rule two')) : undefined;
    fake.script = [read, grep('a'), read, grep('b'), read, grep('c'), read, grep('d'), read, { content: 'done' }];
    await go(s, 'go');
    const at = fake.requests.map((r, i) => (isCompaction(r) ? i : -1)).filter((i) => i >= 0);
    expect(at.length).toBeGreaterThanOrEqual(1);
    expect(at.length).toBeGreaterThanOrEqual(2);
    // Requests between compactions: at least the cooldown (3), counting only the conversation's own requests.
    for (let k = 1; k < at.length; k++) expect(at[k] - at[k - 1] - 1).toBeGreaterThanOrEqual(3);
    expect(s.conversation.view.pinned.constraints).toEqual(['rule one', 'rule two']);
    expect(s.conversation.view.pinned.task).toBe('first task');
    expect(s.conversation.view.messages[0].content).toMatch(/- rule one\n- rule two/);
  });

  it('replaces older tool output in the kept turns with digests, keeping the newest results whole', async () => {
    const s = await session(fourReads);
    for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // no automatic compaction here
    fake.script = [readF('a'), readF('b'), readF('c'), readF('d'), { content: 'done' }];
    await go(s, 'read them all');
    fake.responder = (r) =>
      isCompaction(r) ? facts('read files', 'none') : isDigestRequest(r) ? digestReply(r) : undefined;
    const sent = fake.requests.length;
    expect(await s.compact()).toBe('compacted');
    // The summary first, as a continuation (a cache hit); the digests after it, standing alone. The second digest
    // request comes from the trim that follows when the one kept turn is still over the target.
    expect(
      fake.requests.slice(sent).map((r) => (isCompaction(r) ? 'summary' : isDigestRequest(r) ? 'digest' : '?')),
    ).toEqual(['summary', 'digest', 'digest']);
    const digest = fake.requests.find(isDigestRequest)!;
    expect(digest.messages.map((m) => m.role)).toEqual(['system', 'user']);
    expect(digest.messages.at(-1)!.content).toMatch(
      /<output id="\d+" tool="read_file" call="\{\\"path\\":\\"a\.txt\\"\}">\n[\s\S]*a a a/,
    );
    expect(digest.format).toBeTruthy();
    expect(digest.think).toBe(false);
    expect(digest.model).toBe('small');
    const tools = s.conversation.view.messages.filter((m) => m.role === 'tool');
    expect(tools[0].content).toMatch(
      /^\[earlier output of read_file, compacted from \d+ lines — call read_file again for the full text\]\ndigest of \d+$/,
    );
    expect(tools.at(-1)!.content).toMatch(/d d d/);
  });

  it('starts the cooldown as soon as the history is compacted, even if the trim after it is stopped', async () => {
    const s = await session({ context: { default: 12000 } });
    for (const f of ['a', 'b', 'c']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
    fake.script = [readF('a'), readF('b'), readF('c'), { content: 'done' }];
    await go(s, 'read them all');
    s.config.compaction = { trigger: 0.05, target: 0.3, cooldownSteps: 3 };
    expect(s.shouldCompact()).toBe('summarize');
    // The summary comes back; the digests of the trim that follows (the one turn is over the target) never do.
    fake.responder = (r) =>
      isCompaction(r) ? facts('read files', 'none') : isDigestRequest(r) ? { hang: true } : undefined;
    const stop = new AbortController();
    const compacting = s.compact(stop.signal).catch(() => 'threw');
    await vi.waitFor(() => expect(fake.requests.some(isDigestRequest)).toBe(true));
    stop.abort();
    expect(await compacting).toBe('threw');
    expect(s.conversation.view.summary).toMatch(/Task: read files/);
    // Compacted, so the next step does not summarise again at once.
    expect(s.shouldCompact()).toBe(false);
  });

  it('removes the kept turns’ older tool output when its digest does not come back', async () => {
    const s = await session(fourReads);
    for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
    fake.script = [readF('a'), readF('b'), readF('c'), readF('d'), { content: 'done' }];
    await go(s, 'read them all');
    fake.responder = (r) =>
      isCompaction(r)
        ? facts('read files', 'none')
        : isDigestRequest(r)
          ? { error: { status: 500, message: 'the model gave up' } }
          : undefined;
    expect(await s.compact()).toBe('compacted');
    const tools = s.conversation.view.messages.filter((m) => m.role === 'tool');
    expect(tools[0].content).toMatch(/^\[output removed during compaction/);
    expect(tools.at(-1)!.content).toMatch(/d d d/);
  });

  it('leaves the conversation alone when it changes while the kept turns’ digests are written', async () => {
    const s = await session(fourReads);
    for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
    fake.script = [readF('a'), readF('b'), readF('c'), readF('d'), { content: 'done' }];
    await go(s, 'read them all');
    fake.responder = (r) =>
      isCompaction(r) ? facts('read files', 'none') : isDigestRequest(r) ? cutThen(digestReply(r)) : undefined;
    // A client deletes the last reply while the digests are out.
    const cutThen = <T>(reply: T) => {
      s.conversation.apply({ kind: 'cut', count: s.conversation.view.messages.length - 1 });
      return reply;
    };
    const cutTo = s.conversation.view.messages.length - 1;
    expect(await s.compact()).toBe('changed');
    expect(fake.requests.some(isDigestRequest)).toBe(true);
    // Only the client's cut: no digests, no summary.
    expect(s.conversation.view.messages).toHaveLength(cutTo);
    expect(s.conversation.view.messages.every((m) => !isCompacted(m.content))).toBe(true);
    expect(s.conversation.view.summary).toBe('');
  });

  it('keeps a turn’s position across a compaction, so /rewind finds it and the summarised turns have none', async () => {
    const s = await session();
    s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // only the explicit /compact here
    fake.responder = (r) => (isCompaction(r) ? facts('three questions', 'none') : undefined);
    const filler = ' padding'.repeat(120);
    fake.script = [{ content: 'answer one' }, { content: 'answer two' }, { content: 'answer three' }];
    await go(s, `first question${filler}`);
    await go(s, `second question${filler}`);
    const third = s.conversation.view.position(4); // the third turn starts at message 4
    await go(s, `third question${filler}`);
    expect(s.conversation.view.messages).toHaveLength(6);
    expect(s.conversation.view.indexAt(third)).toBe(4);
    expect(await s.compact()).toBe('compacted');
    const cut = 6 - s.conversation.view.messages.length; // a compaction keeps as many messages as it is given: it removes `cut`
    expect(cut).toBeGreaterThan(0);
    expect(s.conversation.view.indexAt(third)).toBe(4 - cut);
    expect(s.conversation.view.messages[s.conversation.view.indexAt(third)!].content).toContain('third question');
    expect(s.conversation.view.indexAt(s.conversation.view.position(0))).toBeUndefined(); // the first turn was summarised away
    expect(s.conversation.view.indexAt(s.conversation.view.position(s.conversation.view.messages.length))).toBe(
      s.conversation.view.messages.length,
    );
    s.clear(); // a new conversation starts again from position 0
    expect(s.conversation.view.position(2)).toBe(2);
    expect(s.conversation.view.indexAt(0)).toBe(0);
  });

  describe('the cooldown after a summary that did not happen', () => {
    const filler = ' padding'.repeat(120);
    /** A session of three turns, past a trigger it was never compacted for. */
    async function threeTurns() {
      const s = await session();
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // nothing automatic while it fills
      fake.script = [{ content: 'answer one' }, { content: 'answer two' }, { content: 'answer three' }];
      for (const q of ['first', 'second', 'third']) await go(s, `${q} question${filler}`);
      s.config.compaction = { trigger: 0.05, target: 0.3, cooldownSteps: 3 };
      expect(s.shouldCompact()).toBe('summarize');
      return s;
    }

    // A /compact the owner stopped changed nothing, so the next request may summarise as if it had never run.
    it('does not start when the owner stopped the summary', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
      const stop = new AbortController();
      const compacting = s.compact(stop.signal).catch(() => 'threw');
      await vi.waitFor(() => expect(fake.requests.some(isCompaction)).toBe(true));
      stop.abort();
      expect(await compacting).not.toBe('compacted');
      expect(s.shouldCompact()).toBe('summarize');
    });

    it('does not start when /compact failed', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isCompaction(r) ? { error: { status: 500, message: 'the model gave up' } } : undefined);
      expect(await s.compact().catch(() => 'threw')).not.toBe('compacted');
      expect(s.shouldCompact()).toBe('summarize');
    });

    // An automatic summary that came back unfinished is not asked for again on every step of the turn.
    it('still holds off an automatic summary that came back unfinished for the cooldown', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isCompaction(r) ? { content: '' } : undefined);
      fake.script = [grep('lorem'), grep('ipsum'), { content: 'done' }];
      await go(s, 'look around');
      expect(fake.requests.filter(isCompaction)).toHaveLength(1);
    });

    // A step of the turn itself would retry a 500; the summary is optional, so it never ends the turn.
    it('reports an automatic summary the provider refused, holds off the next, and goes on with the turn', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isCompaction(r) ? { error: { status: 500, message: 'internal error' } } : undefined);
      fake.script = [grep('lorem'), grep('ipsum'), { content: 'done' }];
      const evs = await go(s, 'look around');
      expect(fake.requests.filter(isCompaction)).toHaveLength(1);
      expect(evs.filter((e) => e.type === 'notice' && /summary/i.test(e.text))).toHaveLength(1);
      expect(s.conversation.view.messages.at(-1)?.content).toBe('done');
    });

    it('still stops the turn when the owner aborts during the automatic summary', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isCompaction(r) ? { hang: true } : undefined);
      const stop = new AbortController();
      const running = (async () => {
        for await (const _ of s.run('look around', { signal: stop.signal, approve: async () => 'yes' }));
      })().catch((e) => e);
      await vi.waitFor(() => expect(fake.requests.some(isCompaction)).toBe(true));
      stop.abort();
      expect(fake.requests.filter(isCompaction)).toHaveLength(1);
      await running;
    });
  });

  it('maps message counts to positions and back when nothing has been compacted', async () => {
    const s = await session();
    s.conversation.apply({
      kind: 'append',
      messages: [
        { role: 'user', kind: 'owner', content: 'a' },
        { role: 'assistant', content: 'b' },
        { role: 'user', kind: 'owner', content: 'c' },
      ],
    });
    expect(s.conversation.view.indexAt(s.conversation.view.position(3))).toBe(3);
    expect(s.conversation.view.indexAt(s.conversation.view.position(0))).toBe(0);
    expect(s.conversation.view.indexAt(4)).toBeUndefined();
  });

  describe('the git status after the conversation lost the message that carried it', () => {
    const filler = ' padding'.repeat(200);
    const lastSent = () => fake.requests.at(-1)!.messages.at(-1)!.content;
    /** A code session in a git repository whose first turn carried the status, and only the first. */
    async function twoTurns(patch: Partial<Config> = {}) {
      const s = await session(patch);
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.cwd });
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // only the explicit calls here
      fake.responder = (r) =>
        isCompaction(r) || isDroppedTurnsRequest(r) ? facts('two questions', 'none') : undefined;
      fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await go(s, `first question${filler}`);
      await go(s, `second question${filler}`);
      expect(s.conversation.view.messages[0].content).toMatch(/<\/project_files>\n\n<git_status>/);
      expect(s.conversation.view.messages[2].content).not.toMatch(/<git_status>/);
      return s;
    }

    it('sends it with the next message when a hook blocked the first one', async () => {
      const s = await session({
        hooks: [{ event: 'UserPromptSubmit', command: 'if grep -q BLOCKME; then echo "not that one" >&2; exit 2; fi' }],
      });
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: s.cwd });
      fake.script = [{ content: 'one' }];
      const evs = await go(s, 'BLOCKME please');
      expect(evs).toContainEqual({ type: 'notice', text: expect.stringMatching(/hook blocked this message/) });
      expect(s.conversation.view.told.git).toBeUndefined();
      await go(s, 'first question');
      expect(lastSent()).toMatch(/<\/project_files>\n\n<git_status>\nbranch: main/);
    });

    it('sends it again after a compaction summarised that message away', async () => {
      const s = await twoTurns();
      const system = fake.requests.at(-1)!.messages[0];
      expect(await s.compact()).toBe('compacted');
      expect(s.conversation.view.messages.some((m) => m.content.includes('first question'))).toBe(false);
      await go(s, 'third question');
      expect(lastSent()).toMatch(/<git_status>\nbranch: main/);
      // Only the message grows: the prefix the server caches is the same.
      expect(fake.requests.at(-1)!.messages[0]).toEqual(system);
    });

    it('sends it again after the oldest turns were dropped to make room', async () => {
      const s = await twoTurns();
      expect((await s.dropOldTurns()).turns).toBeGreaterThan(0);
      await go(s, 'third question');
      expect(lastSent()).toMatch(/<git_status>\nbranch: main/);
    });

    it('counts only the messages the owner typed among the turns it drops, not a ! run', async () => {
      const s = await session();
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 }; // only the explicit call here
      fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await go(s, `first question${filler}`);
      s.conversation.apply({
        kind: 'append',
        messages: [
          { role: 'user', kind: 'shell', content: shellContext('ls', `a.txt${filler}`, 0) },
          { role: 'assistant', content: '(Noted the output of `ls`.)' },
        ],
      });
      await go(s, `second question${filler}`);
      await go(s, `third question${filler}`);
      // The summary of the dropped turns fails, so they are dropped as they are.
      fake.responder = (r) => (isDroppedTurnsRequest(r) ? { error: { status: 500, message: 'no' } } : undefined);
      // Only the third turn fits: the first two questions go, and the ! run between them is not a turn of its own.
      expect(await s.dropOldTurns()).toEqual({ turns: 2, summarised: false });
      expect(s.conversation.view.messages[0].content).toMatch(/third question/);
      expect(s.conversation.view.numbering.turns).toBe(2);
    });

    it('sends it again after /clear', async () => {
      const s = await twoTurns();
      s.clear();
      await go(s, 'a new start');
      expect(lastSent()).toMatch(/<git_status>\nbranch: main/);
    });

    it('sends a status a UserPromptSubmit hook kept from the model with the next message', async () => {
      const s = await twoTurns({
        hooks: [{ event: 'UserPromptSubmit', command: 'if grep -q BLOCKME; then echo "not that one" >&2; exit 2; fi' }],
      });
      writeFileSync(join(s.cwd, 'new.txt'), 'n'); // the status changes before the blocked message
      const sent = fake.requests.length;
      const evs = await go(s, 'BLOCKME please');
      expect(evs).toContainEqual({ type: 'notice', text: expect.stringMatching(/hook blocked this message/) });
      expect(fake.requests).toHaveLength(sent);
      await go(s, 'third question');
      expect(lastSent()).toMatch(/<git_status>[\s\S]*new\.txt/);
    });
  });

  describe('compacting tool output when the context is nearly full', () => {
    const readF = (f: string) => ({
      tool_calls: [{ function: { name: 'read_file', arguments: { path: `${f}.txt` } } }],
    });
    /** A session that read three big files in one turn, with nothing automatic in the way. */
    async function threeReads() {
      const s = await session();
      for (const f of ['a', 'b', 'c']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(1500));
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
      fake.script = [readF('a'), readF('b'), readF('c'), { content: 'done' }];
      await go(s, 'read them all');
      return s;
    }
    const tools = (s: Awaited<ReturnType<typeof session>>) =>
      s.conversation.view.messages.filter((m) => m.role === 'tool').map((m) => m.content);

    it('replaces older output with the model’s digests in one standalone request', async () => {
      const s = await threeReads();
      fake.responder = (r) => (isDigestRequest(r) ? digestReply(r) : undefined);
      const sent = fake.requests.length;
      const system = fake.requests.at(-1)!.messages[0];
      expect(await s.trimToolOutput(1)).toBeGreaterThan(0);
      const asked = fake.requests.slice(sent);
      expect(asked).toHaveLength(1);
      // Only the outputs, not the conversation: it no longer fits.
      expect(asked[0].messages.some((m) => m.content === system.content)).toBe(false);
      expect(asked[0].tools ?? []).toEqual([]);
      const [a, b, c] = tools(s);
      expect(a).toMatch(
        /^\[earlier output of read_file, compacted from \d+ lines — call read_file again for the full text\]\ndigest of \d+$/,
      );
      expect(b).toMatch(/^\[earlier output of read_file.*\]\ndigest of/);
      expect(c).toMatch(/c c c/);
      // Recorded as a compaction request, not compared with the conversation's own requests.
      const digest = records.filter((r) => r.stepType === 'compaction').at(-1)!;
      expect(digest.prefixBreak).toBeUndefined();
      // Digested output is left alone the next time.
      expect(await s.trimToolOutput(1)).toBe(0);
      expect(fake.requests).toHaveLength(sent + 1);
    });

    it('removes the outputs a garbled reply has no digest for', async () => {
      const s = await threeReads();
      fake.responder = (r) => {
        if (!isDigestRequest(r)) return undefined;
        const [first] = digestIds(r);
        // One good entry, one unknown id, and the second output missing.
        return {
          content: JSON.stringify({
            digests: [
              { id: first, digest: 'kept' },
              { id: 9999, digest: 'stray' },
            ],
          }),
        };
      };
      await s.trimToolOutput(1);
      const [a, b] = tools(s);
      expect(a).toMatch(/\]\nkept$/);
      expect(b).toMatch(
        /^\[output removed to free context \(\d+ lines\) — call read_file again if you still need it\]$/,
      );
    });

    it('removes them all when the reply is not JSON or the request fails, and goes on with the turn', async () => {
      const s = await threeReads();
      fake.responder = (r) => (isDigestRequest(r) ? { content: 'I would rather not' } : undefined);
      await s.trimToolOutput(1);
      expect(
        tools(s)
          .slice(0, 2)
          .every((t) => t.startsWith('[output removed to free context')),
      ).toBe(true);
    });

    it('leaves the conversation as it is when it changes while the digests are written', async () => {
      const s = await threeReads();
      // A client deletes the last reply while the digests are out.
      fake.responder = (r) => {
        if (!isDigestRequest(r)) return undefined;
        s.conversation.apply({ kind: 'cut', count: s.conversation.view.messages.length - 1 });
        return digestReply(r);
      };
      const cutTo = s.conversation.view.messages.length - 1;
      expect(await s.trimToolOutput(1)).toBe(0);
      // Only the client's cut: no digests, no removal notes.
      expect(s.conversation.view.messages).toHaveLength(cutTo);
      expect(s.conversation.view.messages.every((m) => !isCompacted(m.content))).toBe(true);
    });

    it('stops on an abort while the digests are written', async () => {
      const s = await threeReads();
      fake.responder = (r) => (isDigestRequest(r) ? { hang: true } : undefined);
      const stop = new AbortController();
      const trimming = s.trimToolOutput(1, stop.signal).then(
        () => 'finished',
        () => 'threw',
      );
      await vi.waitFor(() => expect(fake.requests.some(isDigestRequest)).toBe(true));
      stop.abort();
      expect(await trimming).toBe('threw');
    });

    it('tells the user in the turn that older output was compacted', async () => {
      const s = await threeReads();
      fake.responder = (r) => (isDigestRequest(r) ? digestReply(r) : undefined);
      s.lastPromptTokens = Math.round(s.numCtx * 0.99); // past the trim level, too full for a summary continuation
      fake.script = [{ content: 'ok' }];
      const evs = await go(s, 'go on');
      expect(evs).toContainEqual({ type: 'notice', text: 'Context nearly full — compacted older tool output' });
      expect(fake.requests.some(isCompaction)).toBe(false);
      expect(tools(s)[0]).toMatch(/digest of/);
    });

    it('falls back to removal notes for every batch once the first batch fails', async () => {
      // Its own window and file size, with room on both sides: the three older outputs must be too much for one
      // digest batch (0.4 of the budget), and the four reads must still fit the turn without an automatic trim. At
      // the shared window that left about 25 tokens a file either way, so any growth of the prompt broke it.
      const s = await session({ context: { default: 8800 } });
      for (const f of ['a', 'b', 'c', 'd']) writeFileSync(join(s.cwd, `${f}.txt`), `${f} `.repeat(2100));
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
      fake.script = [readF('a'), readF('b'), readF('c'), readF('d'), { content: 'done' }];
      await go(s, 'read them all');
      fake.responder = (r) =>
        isDigestRequest(r) ? { error: { status: 500, message: 'the model gave up' } } : undefined;
      const sent = fake.requests.length;
      expect(await s.trimToolOutput(1)).toBeGreaterThan(0);
      const asked = fake.requests.slice(sent);
      expect(asked).toHaveLength(1);
      // The three older outputs needed more than one batch, and the batches after the failed one were never sent.
      expect(digestIds(asked[0]).length).toBeLessThan(3);
      expect(
        tools(s)
          .slice(0, 3)
          .every((t) => t.startsWith('[output removed to free context')),
      ).toBe(true);
      expect(tools(s)[3]).toMatch(/d d d/);
    });

    it('asks for no digests for a few steps after a digest request stalled', async () => {
      const s = await threeReads();
      s.config.watchdog = { requestSec: 0.2, maxTokens: 1000 };
      fake.responder = (r) => (isDigestRequest(r) ? { hang: true } : undefined);
      await s.trimToolOutput(1);
      expect(fake.requests.filter(isDigestRequest)).toHaveLength(1);
      expect(
        tools(s)
          .slice(0, 2)
          .every((t) => t.startsWith('[output removed to free context')),
      ).toBe(true);
      // More output to compact at once: removal notes straight away, without waiting on the server again.
      writeFileSync(join(s.cwd, 'e.txt'), 'e '.repeat(1500));
      fake.responder = (r) => (isDigestRequest(r) ? digestReply(r) : undefined);
      fake.script = [readF('e'), { content: 'done' }];
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
      await go(s, 'and e');
      await s.trimToolOutput(1);
      expect(fake.requests.filter(isDigestRequest)).toHaveLength(1);
      expect(tools(s)[2]).toMatch(/^\[output removed to free context/);
      // The hold lasts compaction.cooldownSteps steps of the turn loop, then digests are asked for again.
      writeFileSync(join(s.cwd, 'f.txt'), 'f '.repeat(1500));
      fake.script = [readF('f'), { content: 'done' }];
      await go(s, 'and f');
      await s.trimToolOutput(1);
      expect(fake.requests.filter(isDigestRequest)).toHaveLength(2);
      expect(tools(s)[3]).toMatch(/digest of/);
    });
  });

  describe('dropping old turns when nothing else is left to compact', () => {
    const filler = ' padding'.repeat(200);
    async function threeTurns() {
      const s = await session();
      s.config.compaction = { trigger: 0.99, target: 0.3, cooldownSteps: 3 };
      fake.script = [{ content: 'one' }, { content: 'two' }, { content: 'three' }];
      await go(s, `first question about the parser${filler}`);
      await go(s, `second question about the lexer${filler}`);
      await go(s, `third question${filler}`);
      return s;
    }

    it('folds the dropped turns into the summary with a standalone request', async () => {
      const s = await threeTurns();
      fake.responder = (r) =>
        isDroppedTurnsRequest(r) ? facts('fix the parser and the lexer', 'tabs only') : undefined;
      const sent = fake.requests.length;
      expect(await s.dropOldTurns()).toEqual({ turns: 2, summarised: true });
      const asked = fake.requests.slice(sent);
      expect(asked).toHaveLength(1);
      const text = asked[0].messages[0].content;
      // The dropped turns and the instruction, nothing of the turn that stays.
      expect(text).toMatch(/User: first question about the parser/);
      expect(text).toMatch(/Assistant: two/);
      expect(text).not.toMatch(/third question/);
      expect(text).toMatch(/\[compaction\][\s\S]*Write down everything needed/);
      expect(asked[0].format).toBeTruthy();
      expect(s.conversation.view.pinned.task).toBe('fix the parser and the lexer');
      expect(s.conversation.view.messages[0].content).toMatch(
        /^<conversation_summary>\nTask: fix the parser and the lexer\nConstraints:\n- tabs only[\s\S]*third question/,
      );
    });

    it('says in the turn that the turns were summarised', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isDroppedTurnsRequest(r) ? facts('the parser', 'none') : undefined);
      s.lastPromptTokens = Math.round(s.numCtx * 0.99);
      fake.script = [{ content: 'ok' }];
      const evs = await go(s, 'go on');
      expect(evs).toContainEqual({
        type: 'notice',
        text: expect.stringMatching(/^Context full — summarized the \d+ oldest turns into the conversation summary\.$/),
      });
    });

    it('changes nothing when the conversation is cut while the summary is written', async () => {
      const s = await threeTurns();
      // A client deletes the last reply while the summary is out.
      fake.responder = (r) => {
        if (!isDroppedTurnsRequest(r)) return undefined;
        s.conversation.apply({ kind: 'cut', count: s.conversation.view.messages.length - 1 });
        return facts('the parser', 'none');
      };
      const cutTo = s.conversation.view.messages.length - 1;
      expect(await s.dropOldTurns()).toEqual({ turns: 0, summarised: false });
      expect(s.conversation.view.messages).toHaveLength(cutTo);
      expect(s.conversation.view.messages[0].content).toMatch(/first question/);
      expect(s.conversation.view.summary).toBe('');
    });

    it('stops on an abort while the summary is written, and drops nothing', async () => {
      const s = await threeTurns();
      fake.responder = (r) => (isDroppedTurnsRequest(r) ? { hang: true } : undefined);
      const before = s.conversation.view.messages;
      const stop = new AbortController();
      const dropping = s.dropOldTurns(stop.signal).then(
        () => 'finished',
        () => 'threw',
      );
      await vi.waitFor(() => expect(fake.requests.some(isDroppedTurnsRequest)).toBe(true));
      stop.abort();
      expect(await dropping).toBe('threw');
      expect(s.conversation.view.messages).toBe(before);
    });

    it('drops them as before when the summary request stalls', async () => {
      const s = await threeTurns();
      s.config.watchdog = { requestSec: 0.2, maxTokens: 1000 };
      fake.responder = (r) => (isDroppedTurnsRequest(r) ? { hang: true } : undefined);
      expect(await s.dropOldTurns()).toEqual({ turns: 2, summarised: false });
      expect(s.conversation.view.summary).toBe('');
      expect(s.conversation.view.messages[0].content).toMatch(/third question/);
    });
  });
});
