/**
 * Every conversation quail saves must load again. The store refuses a saved conversation unless each of its messages
 * has the shape the rest of quail reads (readMessages in src/store/db.ts), and the owner is then told to delete it.
 * So the worst mistake that check can make is to refuse a shape quail itself writes. These tests run real sessions
 * on the three kinds of backend, through everything that puts a message in the history, and hold two things for each
 * saved row: it loads by prefix, by whole id and as the folder's latest, and a load, resume and save writes the same
 * bytes back. A new kind of stored message belongs in here.
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from 'ollama';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildRequest } from '../src/agent/request';
import type { AgentEvent, Session } from '../src/agent/session';
import { shellRunMessages } from '../src/attachments';
import { type Config, DEFAULTS } from '../src/config';
import { resumeSession } from '../src/interaction/lifecycle';
import { replayFrames } from '../src/interaction/replay';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';

const ollama = new FakeOllama();
const hosted = new FakeOpenAI('openai');
const llama = new FakeOpenAI('llama');
const fakes = { ollama, hosted, llama };
type Backend = keyof typeof fakes;

/** A one-pixel PNG, for a message and a tool result that carry an image. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

beforeAll(async () => {
  process.env.QUAIL_DATA_DIR = mkdtempSync(join(tmpdir(), 'quail-shapes-'));
  process.env.QUAIL_DB = join(process.env.QUAIL_DATA_DIR, 't.db');
  store.closeDb();
  await Promise.all([ollama.start(), hosted.start(), llama.start()]);
});
afterAll(() => {
  for (const fake of Object.values(fakes)) fake.close();
  setProviders(DEFAULT_PROVIDERS);
  store.closeDb();
});

/** A session on one backend, in a folder of its own that holds a.txt. */
function session(backend: Backend, mode: 'code' | 'chat', patch: Partial<Config> = {}): Session {
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: ollama.host,
    grounding: 'off',
    checkpoints: false,
    sandbox: false,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    memory: { capture: 'off', remote: '' },
    ...patch,
    models: { ...DEFAULTS.models, code: 'small', chat: 'small', heavy: 'big', fast: 'small' },
  };
  config.providers = {
    ...config.providers,
    fake: { baseUrl: `${hosted.base}/v1`, apiKey: 'k' },
    fakellama: { kind: 'llama-server', baseUrl: `${llama.base}/v1` },
  };
  setProviders(config.providers);
  const model = { ollama: 'small', hosted: 'fake/m', llama: 'fakellama/m' }[backend];
  const cwd = mkdtempSync(join(tmpdir(), 'quail-shapes-proj-'));
  writeFileSync(join(cwd, 'a.txt'), 'hello file');
  return createSession({ config, mode, cwd, model });
}

type RunOptions = {
  images?: string[];
  signal?: AbortSignal;
  approve?: () => Promise<unknown>;
  /** Called with each event as it comes, so a test can interrupt the turn at a point it names. */
  onEvent?: (event: AgentEvent) => void;
};

/** Runs one turn to its end, however it ends: these tests are about what was saved, not what was said. */
async function run(s: Session, input: string, o: RunOptions = {}): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  const turn = s.run(input, {
    signal: o.signal ?? new AbortController().signal,
    approve: (o.approve ?? (async () => 'yes')) as never,
    images: o.images,
  });
  try {
    for await (const event of turn) {
      events.push(event);
      o.onEvent?.(event);
    }
  } catch {
    // An interrupted or refused turn still saves; the checks below read that.
  }
  return events;
}

const call = (name: string, args: Record<string, unknown>, extra: Partial<Reply> = {}): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
  ...extra,
});

const storedText = (id: string) =>
  (store.getDb().prepare('SELECT messages FROM sessions WHERE id = ?').get(id) as { messages: string } | undefined)
    ?.messages;

/**
 * The saved row loads three ways, as exactly what was stored, and a load, resume and save writes the same bytes.
 * `roundTrip: false` is for a row that resuming is meant to change (a tool call left without its result).
 */
function expectLoads(s: Session, o: { roundTrip?: boolean } = {}): void {
  const before = storedText(s.id);
  if (before === undefined) throw new Error('the session was not saved');
  const stored = JSON.parse(before) as unknown[];
  const byId = store.loadSessionById(s.id);
  expect(byId?.messages).toEqual(stored);
  expect(store.loadSession(s.id.slice(0, 8))?.id).toBe(s.id);
  expect(store.latestSession(undefined, s.cwd)?.id).toBe(s.id);
  // Nor is it marked as damaged where conversations are listed.
  const [listed] = store.describeSessions(store.listSessions(undefined, 1000).filter((row) => row.id === s.id));
  expect(listed.description).not.toBe(store.DAMAGED_DESCRIPTION);
  if (o.roundTrip === false || !byId) return;
  resumeSession(s, byId).save();
  expect(storedText(s.id)).toBe(before);
}

describe.each(Object.keys(fakes) as Backend[])('what a session on %s saves loads again', (backend) => {
  const fake = () => fakes[backend];

  it('a reply with thinking, and a message with an image', async () => {
    const s = session(backend, 'chat');
    fake().script = [{ thinking: 'let me think', content: 'hello there' }, { content: 'I see a pixel' }];
    await run(s, 'hi');
    await run(s, 'what is this', { images: [PNG] });
    expect(s.conversation.view.messages.some((m) => m.images?.length)).toBe(true);
    expectLoads(s);
  });

  it('tool calls: alone, with text and thinking, to no tool, with bad or no arguments, two at once, as text', async () => {
    const s = session(backend, 'code');
    s.auto = true;
    s.tools.push({
      name: 'snap',
      description: 'takes a picture',
      schema: z.object({}),
      risk: 'read',
      run: async () => ({ output: 'Screenshot of nothing', images: [PNG] }),
    } as never);
    fake().script = [
      call('read_file', { path: 'a.txt' }),
      call('read_file', { path: 'a.txt', offset: 1 }, { content: 'Reading it again.', thinking: 'why not' }),
      call('no_such_tool', { x: 1 }),
      call('read_file', { nope: true }),
      {
        tool_calls: [
          { function: { name: 'list_dir', arguments: { path: '.' } } },
          { function: { name: 'write_file', arguments: { path: 'b.txt', content: 'b' } } },
        ],
      },
      call('run_command', { command: 'printf "\\033[31mred\\033[0m\\r\\n"; exit 3' }),
      // A tool result that carries an image, often enough for the older screenshots to be pruned.
      ...Array.from({ length: 5 }, () => call('snap', {})),
      { content: 'all done' },
    ];
    const events = await run(s, 'look around');
    expect(events.filter((e) => e.type === 'tool_end').length).toBeGreaterThanOrEqual(9);
    const calls = s.conversation.view.messages.flatMap((m) => m.tool_calls ?? []);
    expect(calls.some((c) => Object.keys(c.function.arguments).length === 0)).toBe(true);
    expect(
      s.conversation.view.messages.some((m) => m.role === 'assistant' && m.tool_calls?.length && m.content === ''),
    ).toBe(true);
    expectLoads(s);

    // A call the model wrote as text, which quail recovers, and a reply cut off at the token limit inside a call.
    fake().script = [
      { content: 'I will read it.\n<tool_call>{"name":"read_file","arguments":{"path":"a.txt"}}</tool_call>' },
      call('write_file', { path: 'big.txt', content: 'x' }, { doneReason: 'length' }),
      { content: 'ok' },
    ];
    await run(s, 'go');
    expectLoads(s);
  });

  it('a turn interrupted while it streamed, while it waited for the model, and at an approval; a refused edit', async () => {
    const s = session(backend, 'code');
    const streaming = new AbortController();
    fake().script = [{ content: 'partial text that never gets to its end because it is stopped', delayMs: 20 }];
    await run(s, 'start', {
      signal: streaming.signal,
      onEvent: (e) => {
        if (e.type === 'text') streaming.abort();
      },
    });
    expectLoads(s);

    const waiting = new AbortController();
    fake().script = [{ content: 'never sent', hang: true }];
    setTimeout(() => waiting.abort(), 60);
    await run(s, 'start again', { signal: waiting.signal });
    expectLoads(s);

    const asking = new AbortController();
    fake().script = [call('write_file', { path: 'c.txt', content: 'c' })];
    await run(s, 'write', {
      signal: asking.signal,
      approve: async () => {
        asking.abort();
        return 'no';
      },
    });
    expectLoads(s);

    fake().script = [call('write_file', { path: 'c.txt', content: 'c' }), { content: 'fine' }];
    await run(s, 'write again', { approve: async () => ({ feedback: 'not that file' }) });
    expectLoads(s);
  });

  it("quail's own messages: a Stop hook, plan feedback and approval, an empty reply", async () => {
    const flag = join(mkdtempSync(join(tmpdir(), 'quail-shapes-stop-')), 'flag');
    const hooked = session(backend, 'code', {
      hooks: [{ event: 'Stop', command: `test -f ${flag} || { touch ${flag}; echo "write a summary" >&2; exit 2; }` }],
    } as never);
    fake().script = [{ content: 'done' }, { content: 'summary: done' }];
    await run(hooked, 'go');
    expect(hooked.conversation.view.messages.some((m) => m.content.startsWith('[Stop hook]'))).toBe(true);
    expectLoads(hooked);

    const planning = session(backend, 'code');
    planning.planMode = true;
    fake().script = [
      { content: 'Plan:\n1. Edit math.js\n2. Run the tests' },
      { content: 'Plan:\n1. Edit math.js\n2. Run the tests\n3. And y' },
      call('exit_plan', { plan: '1. x\n2. y' }),
      { content: 'ok' },
    ];
    let asked = 0;
    await run(planning, 'fix it', { approve: async () => (asked++ === 0 ? { feedback: 'also do y' } : 'yes') });
    expect(planning.conversation.view.messages.some((m) => m.content.startsWith('[plan feedback]'))).toBe(true);
    expectLoads(planning);

    const quiet = session(backend, 'chat');
    fake().script = [{ content: '' }, { content: '' }, { content: 'now words' }];
    await run(quiet, 'say nothing');
    await run(quiet, 'say something');
    expectLoads(quiet);
  });

  it('compaction: a summary, dropped tool output and dropped turns', async () => {
    const s = session(backend, 'code');
    s.auto = true;
    for (const text of ['first', 'second']) {
      fake().script = [call('read_file', { path: 'a.txt' }), { content: `${text} done` }];
      await run(s, text);
    }
    const facts = { task: 'probe', constraints: [], decisions: ['d'], files: ['a.txt'], progress: 'p' };
    fake().script = [{ content: JSON.stringify(facts) }];
    await s.compact();
    s.save();
    expectLoads(s);
    fake().script = [call('read_file', { path: 'a.txt' }), { content: 'third done' }];
    await run(s, 'third');
    await s.trimToolOutput(0);
    s.save();
    expectLoads(s);
    await s.dropOldTurns();
    s.save();
    expectLoads(s);
  });
});

describe('what was saved outside a turn, or by an older quail, loads again', () => {
  it('messages whose requests carry a shorter text, which go out with the same bytes', () => {
    const s = session('ollama', 'code');
    const write = (content: string) => [{ function: { name: 'write_file', arguments: { path: 'a.txt', content } } }];
    const messages = [
      { role: 'user', kind: 'owner' as const, content: 'all of it', sentTo: { m: { content: 'some' } } },
      {
        role: 'assistant',
        content: '',
        tool_calls: write('long'),
        sentTo: { m: { content: '', tool_calls: write('l') } },
      },
      { role: 'tool', content: 'written', tool_name: 'write_file' },
    ];
    s.conversation.apply({ kind: 'append', messages });
    s.save();
    expectLoads(s);
    const saved = store.loadSessionById(s.id)!;
    const request = (history: readonly Message[]) =>
      buildRequest({ prefix: { system: 's', tools: [] }, history, reasoning: 'drop', model: 'm' }).messages.slice(1);
    expect(request(saved.messages)).toEqual(request(messages));
    expect(request(saved.messages)).toMatchObject([{ content: 'some' }, { tool_calls: write('l') }, {}]);
  });

  it('a shell command noted with !cmd', () => {
    const s = session('ollama', 'chat');
    s.conversation.apply({ kind: 'append', messages: shellRunMessages('ls', 'a.txt', 0) });
    expect(s.conversation.view.messages.map((m) => m.kind)).toEqual(['shell', undefined]);
    s.save();
    expectLoads(s);
  });

  it('a session saved while a tool ran: its call gets a result when it is resumed', () => {
    const s = session('ollama', 'code');
    s.conversation.apply({ kind: 'append', messages: [{ role: 'user', kind: 'owner', content: 'go' }] });
    s.conversation.apply({
      kind: 'append',
      messages: [
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }],
        },
      ],
    });
    s.save();
    expectLoads(s, { roundTrip: false });
    const saved = store.loadSessionById(s.id);
    if (!saved) throw new Error('the session was not saved');
    const resumed = resumeSession(s, saved);
    expect(resumed.conversation.view.messages.at(-1)).toMatchObject({
      role: 'tool',
      content: 'Interrupted by the user.',
    });
    // Reopened, the call reads as interrupted, not as one that ran.
    const end = replayFrames(resumed.conversation.view.messages, resumed.tools).find(
      (f) => 'event' in f.body && f.body.event.type === 'tool_end',
    );
    expect(end?.body).toMatchObject({ event: { result: { isError: true, summary: 'interrupted' } } });
  });

  // Shapes earlier versions wrote, from the history of src/agent/session.ts and src/llm/client.ts.
  it.each([
    [
      'a tool call and its raw output, with no thinking and no times',
      [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a' } } }] },
        { role: 'tool', content: 'file text', tool_name: 'read_file' },
        { role: 'assistant', content: 'done' },
      ],
    ],
    [
      'a leading [summary] system message, from before summaries moved into the history',
      [
        { role: 'system', content: '[summary] earlier we did x' },
        { role: 'user', content: 'and now' },
        { role: 'assistant', content: 'yes' },
      ],
    ],
    [
      'tool calls as a hosted model sends them (an id, a type, an index), and a field quail never wrote',
      [
        { role: 'user', content: 'hi', at: 1765650000000 },
        {
          role: 'assistant',
          content: '',
          thinking: 'hm',
          tool_calls: [{ id: 'call_1', type: 'function', function: { index: 0, name: 'x', arguments: {} } }],
          extra: { a: 1 },
        },
        { role: 'tool', content: '', tool_name: 'x' },
        { role: 'assistant', content: 'x\n\n[Interrupted by the user — stop here unless asked to continue.]' },
      ],
    ],
    [
      'tool-call arguments kept as the JSON text a hosted model sent, and a call with none',
      [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ function: { name: 'x', arguments: '{"path":"a"}' } }, { function: { name: 'y' } }],
        },
        { role: 'tool', content: 'one', tool_name: 'x' },
        { role: 'tool', content: 'two', tool_name: 'y' },
      ],
    ],
    ['an empty list of tool calls', [{ role: 'assistant', content: 'hi', tool_calls: [] }]],
    ['no messages at all', []],
  ])('%s', (_what, messages) => {
    const s = session('ollama', 'chat');
    store.saveSession({ id: s.id, mode: 'chat', model: 'small', title: 't', cwd: s.cwd }, []);
    store.getDb().prepare('UPDATE sessions SET messages = ? WHERE id = ?').run(JSON.stringify(messages), s.id);
    expect(store.loadSession(s.id)?.messages).toEqual(messages);
    expect(store.loadSessionById(s.id)?.messages).toEqual(messages);
    // `quail -c` has nothing to carry on with in one that nothing was said in.
    expect(store.latestSession(undefined, s.cwd)?.messages).toEqual(messages.length ? messages : undefined);
    // It opens, too: resuming it builds a session and reads every message without throwing.
    const saved = store.loadSessionById(s.id);
    if (!saved) throw new Error('the session was not saved');
    expect(() => resumeSession(s, saved)).not.toThrow();
  });
});
