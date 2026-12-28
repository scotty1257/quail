import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import { decodeFrame, type Frame } from '../src/engine/protocol/frames';
import type { Frame as ReplayFrame } from '../src/interaction/blocks';
import { NO_ANSWER } from '../src/interaction/question';
import { replay } from '../src/interaction/reduce';
import { FakeOllama } from './fake-ollama';

/*
 * A question from ask_user over the hub: the frames a client is sent, the answers the hub takes for it, and what the
 * model reads afterwards. test/ask-user.test.ts covers the tool and the engine route; this is the protocol's half.
 */

type RequestFrame = Extract<Frame, { kind: 'request' }>;
type ReplyFrame = Extract<Frame, { kind: 'reply' }>;
type EventFrame = Extract<Frame, { kind: 'event' }>;

const fake = new FakeOllama();
const TIMEOUT_MS = 15_000;
let root = '';
let hub: SessionHub;
let nextRequest = 0;

beforeAll(() => fake.start());
afterAll(() => fake.close());

const temp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

function testConfig(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    models,
    memory: { capture: 'off', remote: '' },
  };
}

// idle() first: a request an interrupted turn left on its way must not take the next test's first scripted reply.
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  vi.stubEnv('QUAIL_CONFIG_DIR', temp('quail-hubq-config-'));
  const data = temp('quail-hubq-data-');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  root = temp('quail-hubq-root-');
  hub = new SessionHub({ config: testConfig(), roots: [root] });
});
afterEach(async () => {
  await hub.closeAll();
});

/** A client of the hub: the frames it received, and its connection. */
function client() {
  const frames: Frame[] = [];
  const conn = hub.attach({ send: (f) => frames.push(f) });
  const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
  async function call(method: string, params: Record<string, unknown>): Promise<ReplyFrame> {
    nextRequest += 1;
    const frame = { kind: 'request', requestId: `r${nextRequest}`, method, params } as RequestFrame;
    await conn.handle(frame);
    const reply = frames.find((f): f is ReplyFrame => f.kind === 'reply' && f.requestId === frame.requestId);
    if (!reply) throw new Error(`no reply for ${method}`);
    return reply;
  }
  async function result(method: string, params: Record<string, unknown>) {
    const reply = await call(method, params);
    if (!reply.ok) throw new Error(`${method}: ${reply.error.code} ${reply.error.message}`);
    return reply.result as Record<string, unknown>;
  }
  return { frames, conn, events, call, result };
}
type Client = ReturnType<typeof client>;

async function waitFor<T>(pick: () => T | undefined, what: string): Promise<T> {
  const deadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const found = pick();
    if (found !== undefined) return found;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const controllersOf = (events: EventFrame[], kind: string) =>
  events.flatMap((f) => (f.controller?.kind === kind ? [f.controller as Record<string, unknown>] : []));
const controllerOf = (events: EventFrame[], kind: string) => controllersOf(events, kind)[0];

/** The transcript blocks a client draws from the event frames it holds. */
const blocksOf = (events: EventFrame[]) =>
  replay(
    events.map(
      (f) => ({ seq: f.seq, ...(f.event ? { event: f.event } : { controller: f.controller }) }) as ReplayFrame,
    ),
  ).blocks;

function projectDir() {
  const dir = join(root, `p${++nextRequest}`);
  mkdirSync(dir);
  return dir;
}

/** What the model sends, loosely formatted as a local model does, and the question every surface is shown for it. */
const BACKEND = {
  question: 'Which backend should the app use?',
  options: ['1. SQLite: one file, no server to run', '2. Postgres: needs a server', '3. Flat JSON files', 'Other'],
};
const QUESTION = {
  text: 'Which backend should the app use?',
  options: ['SQLite: one file, no server to run', 'Postgres: needs a server', 'Flat JSON files'],
};

const askUser = (args: Record<string, unknown> = BACKEND) => ({
  tool_calls: [{ function: { name: 'ask_user', arguments: args } }],
});

/** The tool results the model was sent in its `n`th request, in order. */
const toolResults = (n: number) =>
  (fake.requests[n] as { messages: { role: string; content: string }[] }).messages
    .filter((m) => m.role === 'tool')
    .map((m) => m.content);

/** Opens a code-mode conversation whose first turn asks the question, and waits for the request to reach `a`. */
async function askOver(a: Client, after: Array<Record<string, unknown>> = [{ content: 'Using it.' }], args = BACKEND) {
  fake.script = [askUser(args), ...after];
  const cwd = projectDir();
  const opened = await a.result('session.open', { cwd, mode: 'code' });
  const { sessionId, generation } = opened as { sessionId: string; generation: string };
  await a.result('turn.submit', { sessionId, text: 'build the app' });
  const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the question');
  return { cwd, sessionId, generation, asked, decisionId: asked.decisionId as string };
}

const pending = async (c: Client, sessionId: string) =>
  (await c.result('session.snapshot', { sessionId })).pendingDecisions;

describe('a question over the hub', () => {
  it('sends the question with its options, and offers a pick, the user’s own words and a skip', async () => {
    const a = client();
    const { asked, decisionId, sessionId } = await askOver(a);
    expect(asked).toEqual({
      kind: 'approval.requested',
      decisionId,
      tool: 'ask_user',
      label: QUESTION.text,
      risk: 'safe',
      question: QUESTION,
      choices: ['pick', 'feedback', 'no'],
    });
    expect(await pending(a, sessionId)).toEqual([decisionId]);
    // The model waits on the user: nothing was sent on while the question is open.
    expect(fake.requests).toHaveLength(1);
  });

  it('takes a pick, tells every client which option won, and the model reads it', async () => {
    const a = client();
    const b = client();
    const { sessionId, decisionId } = await askOver(a);
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    expect((await b.call('decision.answer', { sessionId, decisionId, answer: { pick: 1 } })).ok).toBe(true);
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');

    for (const c of [a, b]) {
      expect(controllerOf(c.events(), 'approval.answered')).toEqual({
        kind: 'approval.answered',
        decisionId,
        answer: { pick: 1 },
      });
    }
    expect(controllerOf(a.events(), 'turn.ended')).toMatchObject({ outcome: 'done' });
    expect(toolResults(1)).toEqual(['The user chose: SQLite: one file, no server to run']);
    const ended = a.events().find((f) => f.event?.type === 'tool_end')?.event;
    expect(ended).toMatchObject({
      name: 'ask_user',
      result: { output: 'The user chose: SQLite: one file, no server to run', summary: QUESTION.options[0] },
    });
    expect(await pending(a, sessionId)).toEqual([]);
    // Every frame a client was sent is one the protocol lets through, so no transport drops the question.
    for (const f of [...a.frames, ...b.frames]) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });

  it('draws the question on its block, and the option that won once it is answered', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    const waiting = blocksOf(a.events()).find((b) => b.kind === 'approval');
    expect(waiting).toMatchObject({ decisionId, tool: 'ask_user', question: QUESTION });
    expect(waiting).not.toHaveProperty('answer');

    await a.result('decision.answer', { sessionId, decisionId, answer: { pick: 3 } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    const answered = blocksOf(a.events()).find((b) => b.kind === 'approval');
    expect(answered).toMatchObject({ question: QUESTION, answer: 'pick', picked: 3 });
    expect(toolResults(1)).toEqual(['The user chose: Flat JSON files']);
  });

  it('refuses a pick that names no option or that it cannot read, and the question keeps waiting', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    const refused: unknown[] = [
      { pick: 9 },
      { pick: 4 },
      { pick: 0 },
      { pick: 1.5 },
      { pick: '1' },
      { pick: 1, feedback: 'x' },
    ];
    for (const answer of refused) {
      const reply = await a.call('decision.answer', { sessionId, decisionId, answer });
      expect(reply.ok === false && reply.error.code, JSON.stringify(answer)).toBe('invalid');
      expect(await pending(a, sessionId), JSON.stringify(answer)).toEqual([decisionId]);
    }
    expect(controllersOf(a.events(), 'approval.answered')).toEqual([]);
    expect(fake.requests).toHaveLength(1);

    expect((await a.call('decision.answer', { sessionId, decisionId, answer: { pick: 2 } })).ok).toBe(true);
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(toolResults(1)).toEqual(['The user chose: Postgres: needs a server']);
  });

  it('never takes a yes or a grant for a question', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    for (const answer of ['yes', 'always', 'project', { edit: { command: 'ls' } }]) {
      const reply = await a.call('decision.answer', { sessionId, decisionId, answer });
      expect(reply.ok === false && reply.error.code, JSON.stringify(answer)).toBe('invalid');
    }
    expect(await pending(a, sessionId)).toEqual([decisionId]);
    expect(fake.requests).toHaveLength(1);
  });

  it('takes the user’s own words, and the model reads them', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    await a.result('decision.answer', { sessionId, decisionId, answer: { feedback: 'Use DuckDB' } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(controllerOf(a.events(), 'approval.answered')).toMatchObject({ answer: { feedback: 'Use DuckDB' } });
    expect(toolResults(1)).toEqual(['The user answered in their own words: Use DuckDB']);
    expect(blocksOf(a.events()).find((b) => b.kind === 'approval')).toMatchObject({ answer: 'feedback' });
  });

  it('a skip does not end the turn: the model is told nobody picked and goes on', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a, [{ content: 'I chose SQLite.' }]);
    await a.result('decision.answer', { sessionId, decisionId, answer: 'no' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(controllerOf(a.events(), 'approval.answered')).toMatchObject({ answer: 'no' });
    expect(controllerOf(a.events(), 'turn.ended')).toMatchObject({ outcome: 'done' });
    expect(toolResults(1)).toEqual([NO_ANSWER]);
    const block = blocksOf(a.events()).find((b) => b.kind === 'approval');
    expect(block).toMatchObject({ question: QUESTION, answer: 'no' });
    expect(block).not.toHaveProperty('picked');
  });

  it('a client that attaches while the question waits is sent it again, question included, and can answer it', async () => {
    const a = client();
    const { sessionId, generation, asked, decisionId } = await askOver(a);
    a.conn.detach();

    const b = client();
    const snap = await b.result('session.attach', { sessionId, afterSeq: 0, generation });
    expect(snap.pendingDecisions).toEqual([decisionId]);
    expect(controllerOf(b.events(), 'approval.requested')).toEqual(asked);
    expect(blocksOf(b.events()).find((x) => x.kind === 'approval')).toMatchObject({ question: QUESTION });

    await b.result('decision.answer', { sessionId, decisionId, answer: { pick: 2 } });
    await waitFor(() => controllerOf(b.events(), 'turn.ended'), 'the turn to end');
    expect(toolResults(1)).toEqual(['The user chose: Postgres: needs a server']);
  });

  it('a client that missed more than the hub keeps starts over from a replay that still holds the question', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 1 });
    const a = client();
    const { sessionId, asked, decisionId } = await askOver(a);
    // The buffer of one holds nothing of the turn's start, so the client cannot be caught up frame by frame.
    a.conn.detach();

    const b = client();
    const reply = await b.result('session.attach', { sessionId, afterSeq: 1 });
    expect(reply.reset).toBe(true);
    expect(reply.pendingDecisions).toEqual([decisionId]);
    expect(controllersOf(b.events(), 'approval.requested')).toEqual([asked]);
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);

    await b.result('decision.answer', { sessionId, decisionId, answer: { pick: 1 } });
    // The replay closes the turns it shows, the running one included, so the live end is the one after the answer.
    await waitFor(() => {
      const kinds = b.events().map((f) => f.controller?.kind);
      return kinds.lastIndexOf('turn.ended') > kinds.indexOf('approval.answered') && kinds.includes('approval.answered')
        ? true
        : undefined;
    }, 'the turn to end');
    expect(toolResults(1)).toEqual(['The user chose: SQLite: one file, no server to run']);
    expect(blocksOf(b.events()).find((x) => x.kind === 'approval')).toMatchObject({
      question: QUESTION,
      answer: 'pick',
      picked: 1,
    });
  });

  it('Stop while the question waits settles it and ends the turn interrupted: the model is not run on', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a, [{ content: 'never sent' }]);
    await a.result('turn.interrupt', { sessionId });
    const ended = await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(ended).toMatchObject({ outcome: 'interrupted' });
    expect(controllerOf(a.events(), 'approval.answered')).toMatchObject({ decisionId, answer: 'no' });
    expect(await pending(a, sessionId)).toEqual([]);
    // No "No answer was given" result ran the model on: the one request is the one that asked.
    expect(fake.requests).toHaveLength(1);
    // A pick that arrives after Stop answers nothing.
    const late = await a.call('decision.answer', { sessionId, decisionId, answer: { pick: 1 } });
    expect(late.ok === false && late.error.code).toBe('stale');
  });

  /** The finished ask_user call among the frames a client holds, as its transcript row reads it. */
  const askedRow = (c: Client) => {
    const ends = c
      .events()
      .flatMap((f) => (f.event?.type === 'tool_end' && f.event.name === 'ask_user' ? [f.event] : []));
    return ends.map((e) => ({ label: e.label, output: e.result.output, summary: e.result.summary }));
  };
  const CHOSEN = {
    label: QUESTION.text,
    output: 'The user chose: Postgres: needs a server',
    summary: 'Postgres: needs a server',
  };

  it('a conversation reopened from its save replays the question with the answer the user gave', async () => {
    fake.script = [askUser(), { content: 'Using it.' }];
    const cwd = projectDir();
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'build the app' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the question');
    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: { pick: 2 } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(askedRow(a)).toEqual([CHOSEN]);
    await a.result('session.close', { sessionId });

    const b = client();
    expect((await b.result('session.open', { cwd, mode: 'code', resume: sessionId })).sessionId).toBe(sessionId);
    // The replayed row is the live one: the question as it was shown and the option that won, not "earlier".
    expect(askedRow(b)).toEqual([CHOSEN]);
    expect(blocksOf(b.events()).find((x) => x.kind === 'tool')).toMatchObject({
      name: 'ask_user',
      label: QUESTION.text,
      state: 'done',
      summary: CHOSEN.summary,
    });
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
    // Showing the answer sends nothing: the model was asked twice, both times by the first client's turn.
    expect(fake.requests).toHaveLength(2);
  });

  it('a client that starts over from a replay is shown the answered question with its answer', async () => {
    await hub.closeAll();
    hub = new SessionHub({ config: testConfig(), roots: [root], eventBuffer: 1 });
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    await a.result('decision.answer', { sessionId, decisionId, answer: { pick: 2 } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');

    const b = client();
    expect((await b.result('session.attach', { sessionId, afterSeq: 1 })).reset).toBe(true);
    expect(askedRow(b)).toEqual([CHOSEN]);
    for (const f of b.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });

  // The switch must never answer what waits (the terminal's shift+tab allows a waiting approval). The refusal names
  // what the owner sees on the page, which for ask_user is a question, not an approval.
  it('refuses to change auto mode while the question waits, and says a question is waiting', async () => {
    const a = client();
    const { sessionId, decisionId } = await askOver(a);
    for (const auto of [true, false]) {
      const reply = await a.call('session.setAuto', { sessionId, auto });
      expect(reply.ok === false && reply.error).toEqual({
        code: 'busy',
        message: 'A question is waiting. Answer it, then change auto mode.',
      });
    }
    expect(a.events().filter((f) => f.event?.type === 'mode')).toEqual([]);
    expect(controllersOf(a.events(), 'approval.answered')).toEqual([]);
    expect(await pending(a, sessionId)).toEqual([decisionId]);
    expect(fake.requests).toHaveLength(1);

    // Once it is answered the switch works again.
    await a.result('decision.answer', { sessionId, decisionId, answer: { pick: 1 } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(await a.result('session.setAuto', { sessionId, auto: true })).toMatchObject({ auto: true });
  });

  it('still says an approval is waiting when the waiting decision is a call to allow', async () => {
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    fake.script = [
      {
        tool_calls: [
          { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } } },
        ],
      },
      { content: 'done' },
    ];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the approval');

    const reply = await a.call('session.setAuto', { sessionId, auto: true });
    expect(reply.ok === false && reply.error).toEqual({
      code: 'busy',
      message: 'An approval is waiting. Answer it, then change auto mode.',
    });
    expect(await pending(a, sessionId)).toEqual([asked.decisionId]);

    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
  });

  it('refuses a pick for an approval that is not a question, and the approval keeps waiting', async () => {
    const cwd = projectDir();
    writeFileSync(join(cwd, 'a.txt'), 'v1\n');
    fake.script = [
      {
        tool_calls: [
          { function: { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } } },
        ],
      },
      { content: 'done' },
    ];
    const a = client();
    const sessionId = (await a.result('session.open', { cwd, mode: 'code' })).sessionId as string;
    await a.result('turn.submit', { sessionId, text: 'edit it' });
    const asked = await waitFor(() => controllerOf(a.events(), 'approval.requested'), 'the approval');
    expect(asked).not.toHaveProperty('question');
    expect(asked.choices).not.toContain('pick');

    const reply = await a.call('decision.answer', { sessionId, decisionId: asked.decisionId, answer: { pick: 1 } });
    expect(reply.ok === false && reply.error.code).toBe('invalid');
    expect(await pending(a, sessionId)).toEqual([asked.decisionId]);
    expect(fake.requests).toHaveLength(1);

    await a.result('decision.answer', { sessionId, decisionId: asked.decisionId, answer: 'no' });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
  });
});

describe('a question that takes several options, over the hub', () => {
  const FEATURES = {
    question: 'Which features should the app have?',
    options: ['1. Search', '2. Dark mode', '3. Export to CSV', 'Other'],
    multiple: true,
  };
  const SHOWN = {
    text: 'Which features should the app have?',
    options: ['Search', 'Dark mode', 'Export to CSV'],
    multiple: true,
  };
  const askMany = (a: Client) => askOver(a, [{ content: 'Building them.' }], FEATURES);
  /** How the finished call reads in a transcript: live its card stands for it, reopened its row does. */
  const ended = (c: Client) => c.events().find((f) => f.event?.type === 'tool_end')?.event;
  const card = (c: Client) => blocksOf(c.events()).find((b) => b.kind === 'approval');

  it('says that several may be ticked, and offers ticks, the user’s own words and a skip', async () => {
    const a = client();
    const { asked, decisionId } = await askMany(a);
    expect(asked).toEqual({
      kind: 'approval.requested',
      decisionId,
      tool: 'ask_user',
      label: SHOWN.text,
      risk: 'safe',
      question: SHOWN,
      choices: ['picks', 'feedback', 'no'],
    });
    for (const f of a.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
  });

  it('takes the ticks and the words, tells every client, and a reopened conversation shows the same answer', async () => {
    const a = client();
    const b = client();
    const { cwd, sessionId, decisionId } = await askMany(a);
    await b.result('session.attach', { sessionId, afterSeq: 0 });
    const answer = { picks: { options: [3, 1], words: 'bigger fonts\n- and icons' } };
    expect((await b.call('decision.answer', { sessionId, decisionId, answer })).ok).toBe(true);
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');

    const output = [
      'The user chose these options:',
      '- Search',
      '- Export to CSV',
      'They also answered in their own words: bigger fonts',
      '- and icons',
    ].join('\n');
    const summary = 'Search; Export to CSV; bigger fonts - and icons';
    expect(toolResults(1)).toEqual([output]);
    for (const c of [a, b]) {
      expect(controllerOf(c.events(), 'approval.answered')).toEqual({ kind: 'approval.answered', decisionId, answer });
      expect(card(c)).toMatchObject({ question: SHOWN, answer: 'picks', picks: [3, 1], note: answer.picks.words });
      expect(ended(c)).toMatchObject({ name: 'ask_user', label: SHOWN.text, result: { output, summary } });
      for (const f of c.frames) expect(decodeFrame(JSON.stringify(f)).ok, JSON.stringify(f)).toBe(true);
    }

    await a.result('session.close', { sessionId });
    const later = client();
    await later.result('session.open', { cwd, mode: 'code', resume: sessionId });
    expect(ended(later)).toMatchObject({ name: 'ask_user', label: SHOWN.text, result: { output, summary } });
    const row = blocksOf(later.events()).find((b) => b.kind === 'tool');
    expect(row).toMatchObject({ name: 'ask_user', label: SHOWN.text, state: 'done', summary });
  });

  it('refuses ticks that name no option, and one pick, and the question keeps waiting', async () => {
    const a = client();
    const { sessionId, decisionId } = await askMany(a);
    const refused: unknown[] = [
      { picks: { options: [] } },
      { picks: { options: [1, 1] } },
      { picks: { options: [1, 4] } },
      { picks: { options: ['1'] } },
      { picks: { options: [1], extra: true } },
      { pick: 1 },
      'yes',
    ];
    for (const answer of refused) {
      const reply = await a.call('decision.answer', { sessionId, decisionId, answer });
      expect(reply.ok === false && reply.error.code, JSON.stringify(answer)).toBe('invalid');
      expect(await pending(a, sessionId), JSON.stringify(answer)).toEqual([decisionId]);
    }
    expect(controllersOf(a.events(), 'approval.answered')).toEqual([]);
    expect(fake.requests).toHaveLength(1);

    await a.result('decision.answer', { sessionId, decisionId, answer: { picks: { options: [2] } } });
    await waitFor(() => controllerOf(a.events(), 'turn.ended'), 'the turn to end');
    expect(toolResults(1)).toEqual(['The user chose these options:\n- Dark mode']);
  });

  it('refuses ticks for a question that takes one option', async () => {
    const a = client();
    const { sessionId, decisionId, asked } = await askOver(a);
    expect(asked.question).not.toHaveProperty('multiple');
    const reply = await a.call('decision.answer', { sessionId, decisionId, answer: { picks: { options: [1] } } });
    expect(reply.ok === false && reply.error.code).toBe('invalid');
    expect(await pending(a, sessionId)).toEqual([decisionId]);
  });
});
