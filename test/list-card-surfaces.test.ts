import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { parseCliArgs } from '../src/cli/args';
import { runHeadless } from '../src/cli/headless';
import { runInteractive } from '../src/cli/interactive';
import { sessionCommand } from '../src/cli/session';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHost } from '../src/engine/host';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol';
import { resumeSession, switchMode } from '../src/interaction/lifecycle';
import { LIST_CARD_LINE } from '../src/interaction/strip';
import { createSession } from '../src/modes';
import * as store from '../src/store/db';
import { FakeOllama } from './fake-ollama';

/**
 * Which surfaces tell the model that the user sees a list on a card (LIST_CARD_LINE). Told so where no card is drawn,
 * a model leaves the list out of its answer and the user never sees it.
 */
vi.mock('../src/cli/headless', () => ({ runHeadless: vi.fn(async () => {}) }));
vi.mock('../src/cli/interactive', () => ({ runInteractive: vi.fn(async () => {}), offerTrust: async () => undefined }));
vi.mock('../src/shutdown', async (real) => ({
  ...(await real<typeof import('../src/shutdown')>()),
  shutdown: { install: () => {}, onShutdown: () => {}, run: () => {} },
}));

type EventFrame = Extract<Frame, { kind: 'event' }>;
type RequestFrame = Extract<Frame, { kind: 'request' }>;

const fake = new FakeOllama();
const LIST = { tool_calls: [{ function: { name: 'todos', arguments: { action: 'list' } } }] };

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'quail-list-surfaces-')), 'q.db'));
  store.closeDb();
  store.addTodo('Order seed');
  fake.reset();
});
afterEach(() => {
  store.closeDb();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const folder = () => realpathSync(mkdtempSync(join(tmpdir(), 'quail-list-cwd-')));

function config(): Config {
  const models = Object.fromEntries(Object.keys(DEFAULTS.models).map((k) => [k, 'small'])) as Config['models'];
  return {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    models,
    memory: { capture: 'off', remote: '' },
  };
}

const open = (o: { drawsCards?: boolean } = {}) =>
  createSession({ config: config(), mode: 'chat', cwd: folder(), model: 'small', ...o });

/** Runs a turn in which the model lists the todos. */
async function listTodos(s: Session, interactive?: boolean, spoken?: boolean): Promise<void> {
  fake.script = [LIST, { content: 'One thing.' }];
  const signal = new AbortController().signal;
  for await (const _ of s.run('What is on my list?', { signal, approve: async () => 'yes', interactive, spoken })) {
  }
}

/** What the model read as the result of each todo list so far. */
const listsRead = () => (fake.requests.at(-1)?.messages ?? []).filter((m) => m.role === 'tool').map((m) => m.content);
const WITH_LINE = `#1 Order seed\n${LIST_CARD_LINE}`;
const WITHOUT = '#1 Order seed';

describe('a conversation told that its surface draws cards', () => {
  it('says so to the model on every turn, whether or not someone can answer an approval in it', async () => {
    const s = open({ drawsCards: true });
    await listTodos(s, true);
    await listTodos(s);
    expect(listsRead().map((text) => text.startsWith(WITH_LINE))).toEqual([true, true]);
  });

  it('is needed: an approval that can be answered is not enough', async () => {
    const s = open();
    await listTodos(s, true);
    expect(listsRead()).toEqual([expect.stringContaining(WITHOUT)]);
    expect(listsRead()[0]).not.toContain(LIST_CARD_LINE);
  });

  it('keeps it through /code, /chat and /resume, and a subagent, whose results nobody sees, never has it', async () => {
    for (const drawsCards of [true, false]) {
      const s = open({ drawsCards });
      await listTodos(s);
      s.save();
      const code = switchMode(s, 'code');
      expect(code.drawsCards).toBe(drawsCards);
      expect(resumeSession(s, store.loadSession(s.id) as store.LoadedSession).drawsCards).toBe(drawsCards);
      // makeAgent is private: the task tool is its only caller.
      const make = (code as unknown as { makeAgent: (p: Session, n: string) => Session | undefined }).makeAgent;
      expect(make(code, 'explore')?.drawsCards).toBe(false);
    }
  });
});

describe('the open todos sent with each chat message', () => {
  /** The open todos and what follows them in the context of the first message the model read. */
  const sent = () =>
    fake.requests
      .at(-1)
      ?.messages.find((m) => m.role === 'user')
      ?.content.match(/^Open todos:\n([\s\S]*?)\n<\/context>/m)?.[1];

  it('ask for the tool where a card is drawn, or the model answers from them and no card comes', async () => {
    await listTodos(open({ drawsCards: true }));
    expect(sent()).toMatch(/^- #1 Order seed\nIf the user asks what is on this list .* call todos with action "list" /);
  });

  it('are a plain list in Talk mode, where the user asked to hear them, and so is what the tool answers', async () => {
    const s = open({ drawsCards: true });
    await listTodos(s, true, true);
    expect(sent()).toMatch(/^- #1 Order seed\nThe user spoke this message/);
    expect(listsRead()[0]).toContain(WITHOUT);
    expect(listsRead()[0]).not.toContain(LIST_CARD_LINE);
    await listTodos(s, true);
    expect(listsRead()[1]).toContain(LIST_CARD_LINE);
  });

  it('are a plain list where none is', async () => {
    await listTodos(open());
    expect(sent()).toBe('- #1 Order seed');
  });
});

describe('who draws cards', () => {
  const request = (method: string, params: object) =>
    ({ kind: 'request', requestId: method, method, params }) as unknown as RequestFrame;
  const ended = (frames: Frame[]) =>
    vi.waitFor(() =>
      expect(frames.some((f) => f.kind === 'event' && (f as EventFrame).controller?.kind === 'turn.ended')).toBe(true),
    );
  /** Opens a conversation, sends a message and waits for the turn, over whatever `handle` reaches. */
  async function turnOver(frames: Frame[], handle: (f: RequestFrame) => unknown, cwd: string) {
    fake.script = [LIST, { content: 'One thing.' }];
    await handle(request('session.open', { cwd, mode: 'chat' }));
    const reply = frames.find((f) => f.kind === 'reply');
    const { sessionId } = (reply as unknown as { result: { sessionId: string } }).result;
    await handle(request('turn.submit', { sessionId, text: 'What is on my list?' }));
    await ended(frames);
  }

  it('the page does, over the hub', async () => {
    const cwd = folder();
    const hub = new SessionHub({ config: config(), roots: [cwd] });
    const frames: Frame[] = [];
    const page = hub.attach({ send: (f) => frames.push(f) });
    await turnOver(frames, (f) => page.handle(f), cwd);
    expect(listsRead()[0]).toContain(WITH_LINE);
    await hub.closeAll();
  });

  it('the Mac app’s helper does not: that app has no cards', async () => {
    const frames: Frame[] = [];
    const host = new SessionHost({ config: config(), send: (f) => frames.push(f) });
    await turnOver(frames, (f) => host.handle(f), folder());
    expect(listsRead()[0]).toContain(WITHOUT);
    expect(listsRead()[0]).not.toContain(LIST_CARD_LINE);
    await host.closeAll();
  });

  it('the terminal app does, and a headless run does not, whatever it prints', async () => {
    const drew = async (argv: string[]) => {
      vi.clearAllMocks();
      await sessionCommand(config(), parseCliArgs(argv));
      const [shown] = vi.mocked(runInteractive).mock.calls[0] ?? [];
      const [printed] = vi.mocked(runHeadless).mock.calls[0] ?? [];
      return { shown: shown?.drawsCards, printed: printed?.drawsCards };
    };
    const tty = [process.stdin, process.stdout].map((s) => [s, Object.getOwnPropertyDescriptor(s, 'isTTY')] as const);
    for (const [stream] of tty) Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
    try {
      expect(await drew(['chat', 'hi'])).toEqual({ shown: true, printed: undefined });
      expect(await drew(['chat', '--inline', 'hi'])).toEqual({ shown: true, printed: undefined });
      expect(await drew(['-p', 'hi'])).toEqual({ shown: undefined, printed: false });
      for (const format of ['json', 'stream-json'])
        expect(await drew(['-p', 'hi', '--output-format', format])).toEqual({ shown: undefined, printed: false });
    } finally {
      for (const [stream, was] of tty)
        if (was) Object.defineProperty(stream, 'isTTY', was);
        else Reflect.deleteProperty(stream, 'isTTY');
    }
  });
});
