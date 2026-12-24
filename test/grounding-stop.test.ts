import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Session } from '../src/agent/session';
import type { Config } from '../src/config';
import type { Frame } from '../src/engine/protocol/frames';
import { FakeOllama } from './fake-ollama';
import { fullscreenApp, until } from './fullscreen-app';
import { realTempDir } from './helpers';

/*
 * Stop while quail plans and runs the web search it makes before an answer (`grounding = "always"`, #538). The message
 * is not in the conversation yet then, and it was lost.
 */

type Hits = { title: string; url: string; snippet: string }[];
const web = vi.hoisted(() => ({
  search: (_signal: AbortSignal): Promise<Hits> => Promise.resolve([]),
  read: (_signal: AbortSignal): Promise<{ title: string; text: string; cut: boolean }> => new Promise(() => {}),
}));
vi.mock('../src/tools/web', async (orig) => ({
  ...(await orig<typeof import('../src/tools/web')>()),
  searchProvider: () => 'duckduckgo',
  search: vi.fn((_c: unknown, _q: string, _n: number, signal: AbortSignal) => web.search(signal)),
  fetchReadable: vi.fn((_url: string, signal: AbortSignal) => web.read(signal)),
}));

const { DEFAULTS } = await import('../src/config');
const { SessionHub } = await import('../src/engine/hub');
const { INTERRUPTED_NOTE, stripContext } = await import('../src/interaction/strip');
const { createSession } = await import('../src/modes');
const { loadSession } = await import('../src/store/db');
const { search, fetchReadable } = await import('../src/tools/web');

const fake = new FakeOllama();
const HIT = { title: 'Good', url: 'https://good.example/page', snippet: 'a snippet' };
const ASKED = 'what is new in the news?';
const PICTURE = 'iVBORw0KGgo=';

/** What a request does when it is stopped: it ends with an AbortError, as fetch does. */
const heldUntilStop = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
  });

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  const data = realTempDir('grounding-stop-data');
  vi.stubEnv('QUAIL_CONFIG_DIR', data);
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  fake.reset();
  fake.capabilities = ['completion', 'tools', 'vision'];
  // The search is planned with a format; every other request is an answer.
  fake.responder = (req) => (req.format ? { content: '{"search":true,"query":"news"}' } : undefined);
  web.search = () => Promise.resolve([HIT]);
  web.read = heldUntilStop;
  vi.mocked(search).mockClear();
  vi.mocked(fetchReadable).mockClear();
});
afterEach(() => vi.unstubAllEnvs());

const config = (): Config => ({
  ...structuredClone(DEFAULTS),
  host: fake.host,
  local: { ...DEFAULTS.local, start: false },
  grounding: 'always',
  checkpoints: false,
  memory: { capture: 'off', remote: '' },
  models: { ...DEFAULTS.models, chat: 'small', ask: 'small', fast: 'small', heavy: 'small', embed: '' },
});

/** The steps before the answer, each held open until Stop, and how a test knows that it is there. */
const STEPS: [string, () => void, () => boolean][] = [
  [
    'the search is planned',
    () => (fake.responder = (req) => (req.format ? { hang: true } : undefined)),
    () => fake.requests.length > 0,
  ],
  ['the web is searched', () => (web.search = heldUntilStop), () => vi.mocked(search).mock.calls.length > 0],
  ['the pages are read', () => {}, () => vi.mocked(fetchReadable).mock.calls.length > 0],
];

/** Sends `text`, and stops the turn once `there`; the answer when nothing is to be waited for. */
async function send(s: Session, text: string, there?: () => boolean, images?: string[]): Promise<AgentEvent[]> {
  const stop = new AbortController();
  const events: AgentEvent[] = [];
  const turn = (async () => {
    const opts = { signal: stop.signal, approve: async () => 'yes' as const, ownWords: text, images };
    for await (const ev of s.run(text, opts)) events.push(ev);
  })().catch((e: Error) => {
    if (e.name !== 'AbortError') throw e;
  });
  if (there) {
    await vi.waitFor(() => expect(there()).toBe(true), { timeout: 5000 });
    stop.abort();
  }
  await turn;
  return events;
}

const answers = () => fake.requests.filter((r) => !r.format);

describe.each(['chat', 'ask'] as const)('Stop during the automatic web search in %s mode', (mode) => {
  it.each(STEPS)('keeps the message while %s, as a stopped one', async (_step, hold, there) => {
    hold();
    const s = createSession({ config: config(), mode, cwd: realTempDir('grounding-stop'), model: 'small' });
    await send(s, ASKED, there, [PICTURE]);
    const kept = s.conversation.view.messages;
    expect(kept.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(kept[0]).toMatchObject({ kind: 'owner', ownWords: ASKED, images: [PICTURE] });
    expect(kept[0].content).not.toContain('<web_results');
    expect(kept[1].content).toBe(INTERRUPTED_NOTE);
    expect(loadSession(s.id)?.messages).toHaveLength(2);
    expect(answers()).toHaveLength(0);
  });
});

/** Goes on as it does with nothing to hold it: the search finds a page, which is read, and the model answers. */
function letGo() {
  fake.requests = [];
  fake.responder = (req) => (req.format ? { content: '{"search":true,"query":"news"}' } : { content: 'Much.' });
  web.search = () => Promise.resolve([HIT]);
  web.read = () => Promise.resolve({ title: 'Good', text: 'page text that says more', cut: false });
}

describe('Stop during the automatic web search in quail web and the app', () => {
  const hubs: InstanceType<typeof SessionHub>[] = [];
  let root = '';
  let n = 0;
  beforeEach(() => {
    root = realTempDir('grounding-stop-root');
  });
  afterEach(async () => {
    for (const hub of hubs.splice(0)) await hub.closeAll();
  });
  function engine() {
    const hub = new SessionHub({ config: config(), roots: [root] });
    hubs.push(hub);
    const frames: Frame[] = [];
    const conn = hub.attach({ send: (f) => frames.push(f) });
    const ask = async (method: string, params: Record<string, unknown>) => {
      const requestId = `r${++n}`;
      await conn.handle({ kind: 'request', requestId, method, params } as never);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
      return reply.result as Record<string, unknown>;
    };
    const ended = () =>
      frames.flatMap((f) => (f.kind === 'event' && f.controller?.kind === 'turn.ended' ? [f.controller] : []));
    /** The owner's messages in a conversation opened again, as a page that is loaded again gets them. */
    const replayed = async (sessionId: string) => {
      const from = frames.length;
      await ask('session.attach', { sessionId });
      return frames
        .slice(from)
        .flatMap((f) =>
          f.kind === 'event' && f.controller?.kind === 'turn.started' ? [stripContext(f.controller.input)] : [],
        );
    };
    return { hub, ask, ended, replayed };
  }

  it.each(STEPS)('numbers the message while %s, and Retry sends it once', async (_step, hold, there) => {
    hold();
    const a = engine();
    const { sessionId } = await a.ask('session.open', { cwd: root, mode: 'chat' });
    await a.ask('turn.submit', { sessionId, text: ASKED, images: [PICTURE] });
    await vi.waitFor(() => expect(there()).toBe(true), 5000);
    await a.ask('turn.interrupt', { sessionId });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(1), 5000);
    expect(a.ended()[0]).toMatchObject({ outcome: 'interrupted', turn: 1 });

    letGo();
    await a.ask('session.revise', { sessionId, action: 'retry' });
    await vi.waitFor(() => expect(a.ended()).toHaveLength(2), 5000);
    expect(a.ended()[1]).toMatchObject({ outcome: 'done', turn: 1 });
    expect(answers()).toHaveLength(1);
    const sent = answers()[0].messages.filter((m) => m.role === 'user');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ images: [PICTURE] });
    expect(sent[0].content.split(ASKED)).toHaveLength(2);
    expect(sent[0].content).toContain('page text that says more');
    expect(loadSession(sessionId as string)?.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it.each(STEPS)('keeps the message when the engine stops while %s', async (_step, hold, there) => {
    hold();
    const a = engine();
    const { sessionId } = await a.ask('session.open', { cwd: root, mode: 'chat' });
    await a.ask('turn.submit', { sessionId, text: ASKED });
    await vi.waitFor(() => expect(there()).toBe(true), 5000);
    await a.hub.closeAll();
    expect(await engine().replayed(sessionId as string)).toEqual([ASKED]);
  });
});

describe('Esc during the automatic web search in the terminal', { timeout: 30_000 }, () => {
  const searching = async () => {
    web.search = heldUntilStop;
    const a = await fullscreenApp(fake, { columns: 120, rows: 40 });
    a.session.grounding = 'always';
    await a.press(`${ASKED}\r`);
    await until(() => vi.mocked(search).mock.calls.length > 0, 'the search');
    return a;
  };

  it('keeps the message, and /retry sends it once', async () => {
    const a = await searching();
    try {
      await a.press('\x1b');
      await until(() => a.has('Interrupted'), 'the end of the turn');
      expect(a.session.conversation.view.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
      letGo();
      await a.run('/retry');
      await until(() => a.has('Much.'), 'the answer');
      expect(answers()).toHaveLength(1);
      expect(answers()[0].messages.filter((m) => m.role === 'user')).toHaveLength(1);
    } finally {
      a.stop();
    }
  });

  it('keeps the message when quail is left', async () => {
    const a = await searching();
    await a.run('/exit');
    await a.exited;
    // What quail does next, on its way out (src/cli/interactive.tsx).
    a.session.save();
    expect(loadSession(a.session.id)?.messages[0]).toMatchObject({ role: 'user', ownWords: ASKED });
  });
});
