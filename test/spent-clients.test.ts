import { realpathSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { SessionHub } from '../src/engine/hub';
import type { Frame } from '../src/engine/protocol/frames';
import { formatRequestRows, summarizeTurn } from '../src/interaction/turnstats';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import { createSession } from '../src/modes';
import { closeDb } from '../src/store/db';
import { App } from '../src/ui/app';
import { costText } from '../src/util/cost';
import { applyFrame, emptyConversation } from '../web/src/store';
import { held, type Reply } from './fake-ollama';
import { FakeOpenAI } from './fake-openai';
import { tempDir, watchWrites } from './helpers';

/**
 * What a turn paid for beside its replies (the `spent` event), as the ones who show it get it: a page that follows the
 * conversation, a page that opens it later, and the terminal app.
 */

const router = new FakeOpenAI('openai');
beforeAll(() => router.start());
afterAll(() => router.close());
beforeEach(() => {
  const data = tempDir('spent-data');
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', `${data}/t.db`);
  closeDb();
});
afterEach(() => {
  setProviders(DEFAULT_PROVIDERS);
  router.reset();
  closeDb();
  vi.unstubAllEnvs();
});

function testConfig(): Config {
  const model = 'openrouter/m';
  const config: Config = {
    ...structuredClone(DEFAULTS),
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: model, code: model, heavy: '', fast: model, embed: '' },
    ui: { ...DEFAULTS.ui, notify: false },
  };
  config.providers = { ...config.providers, openrouter: { baseUrl: `${router.base}/v1`, apiKey: 'k' } };
  setProviders(config.providers);
  return config;
}

const cost = (usd: number) => ({ usage: { cost: usd } });
/** A turn of $0.15 that saves a memory, then drops a try that only thought once `until` settles, and answers. */
const turnReplies = (until?: Promise<void>): Reply[] => [
  {
    tool_calls: [{ function: { name: 'memory', arguments: { action: 'save', text: 'Has a beagle named Pepper.' } } }],
    ...cost(0.01),
  },
  { content: '{"kind":"relationship","sensitive":false,"entities":[]}', ...cost(0.04) },
  { thinking: 'Hm, let me see. ', doneReason: 'length', until, ...cost(0.08) },
  { content: 'Noted.', ...cost(0.02) },
];
const WHOLE_TURN = { cost: '$0.15', rest: 'also $0.12: memory, dropped replies' };

type EventFrame = Extract<Frame, { kind: 'event' }>;

describe('on a page', () => {
  let hub: SessionHub;
  let asked = 0;
  afterEach(() => hub.closeAll());

  function page() {
    const frames: Frame[] = [];
    const connection = hub.attach({ send: (f) => frames.push(f) });
    const events = () => frames.filter((f): f is EventFrame => f.kind === 'event');
    async function result(method: string, params: Record<string, unknown>) {
      const requestId = `r${++asked}`;
      await connection.handle({ kind: 'request', requestId, method, params } as never);
      const reply = frames.find((f) => f.kind === 'reply' && f.requestId === requestId);
      if (reply?.kind !== 'reply' || !reply.ok) throw new Error(`${method}: ${JSON.stringify(reply)}`);
      return reply.result as Record<string, unknown>;
    }
    const spent = () => events().flatMap(({ event }) => (event?.type === 'spent' ? [event.on] : []));
    const ended = () => events().some((f) => f.controller?.kind === 'turn.ended');
    /** What the page says the turn cost, and what it says the rest went to. */
    function shown() {
      const drawn = events().reduce(
        (state, f) => applyFrame(state, JSON.parse(JSON.stringify(f)), 1),
        emptyConversation({ mode: 'chat' } as never),
      );
      const [turn] = Object.values(drawn.stats.turns);
      return { cost: costText(summarizeTurn(turn)), rest: formatRequestRows(turn).at(-1) };
    }
    return { result, spent, ended, shown };
  }

  it('is the same for one that joins in the middle of the turn, or after it', async () => {
    const root = realpathSync(tempDir('spent-root'));
    hub = new SessionHub({ config: testConfig(), roots: [root] });
    const first = page();
    const { sessionId } = await first.result('session.open', { cwd: root, mode: 'chat' });
    const dropped = held();
    router.script = turnReplies(dropped.until);
    await first.result('turn.submit', { sessionId, text: 'hi' });
    await vi.waitFor(() => expect(first.spent()).toEqual(['memory']), 8000);

    const joined = page();
    await joined.result('session.attach', { sessionId, afterSeq: 0 });
    expect(joined.spent()).toEqual(['memory']);
    dropped.release();
    await vi.waitFor(() => expect(joined.ended()).toBe(true), 8000);

    const late = page();
    await late.result('session.attach', { sessionId, afterSeq: 0 });
    for (const each of [first, joined, late]) {
      expect(each.spent()).toEqual(['memory', 'dropped']);
      expect(each.shown()).toEqual(WHOLE_TURN);
    }
  });
});

describe('in the terminal app', () => {
  it('is in the line under the answer, and Ctrl+O names what it was', async () => {
    const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
    Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
    const stdout = Object.assign(new PassThrough(), { columns: 140, rows: 50 }) as unknown as NodeJS.WriteStream;
    let frame = '';
    watchWrites(stdout, (text) => {
      frame = text;
    });
    const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const shows = (text: string) => vi.waitFor(() => expect(plain()).toContain(text), 10_000);
    const session = createSession({
      config: testConfig(),
      mode: 'chat',
      cwd: tempDir('spent-app'),
      model: 'openrouter/m',
    });
    const app = render(createElement(App, { session, version: 'test', fullscreen: true }), {
      stdin,
      stdout,
      debug: true,
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      router.script = turnReplies();
      stdin.push('hi');
      await shows('› hi');
      stdin.push('\r');
      await shows(` · ${WHOLE_TURN.cost}`);
      expect(plain()).not.toContain(WHOLE_TURN.rest);
      stdin.push('\x0f'); // Ctrl+O
      await shows(WHOLE_TURN.rest);
    } finally {
      app.unmount();
    }
  });
});
