import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { createSession } from '../src/modes';
import * as store from '../src/store/assistant';
import { openWants } from '../src/store/nudges';
import { App } from '../src/ui/app';
import { stoodStill } from '../src/ui/awake';
import { FakeOllama, type FakeRequest, type Reply } from './fake-ollama';
import { assistantAtWork, assistantGone, mail, propose, stateOf } from './fakes/assistant-rows';
import { type FakePerformer, standIn } from './fakes/performers';
import { watchWrites } from './helpers';

vi.mock('../src/autonomy/perform', async (real) => (await import('./fakes/performers')).withStandIns(await real()));
vi.mock('../src/tools/assistant/effecttools', async (real) =>
  (await import('./fakes/effect-tools')).withFakeTools(await real()),
);
vi.mock('node:child_process', async (real) => ({ ...(await real<object>()), spawn: vi.fn() }));

/*
 * /assistant in the running terminal app, typed while the model works: its box, and the question the model asks while
 * that box is open. One key must never answer both.
 */
const fake = new FakeOllama();
let sent: FakePerformer;
const stdinWas = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

beforeAll(() => fake.start());
afterAll(() => fake.close());
beforeEach(() => {
  assistantAtWork();
  vi.useRealTimers(); // the app draws by them
  sent = standIn('mail.send');
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
});
afterEach(async () => {
  await fake.idle();
  fake.reset();
  assistantGone();
  if (stdinWas) Object.defineProperty(process.stdin, 'isTTY', stdinWas);
  else Reflect.deleteProperty(process.stdin, 'isTTY');
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app in a chat, on a terminal of 40 rows whose keys the test presses. */
function open(change: (config: Config) => void = () => {}) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40 }) as unknown as NodeJS.WriteStream;
  const frames: string[] = [];
  watchWrites(stdout, (chunk) => void frames.push(chunk));
  const config: Config = {
    ...structuredClone(DEFAULTS),
    ...{ host: fake.host, grounding: 'off', checkpoints: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    assistant: { ...DEFAULTS.assistant, on: true },
  };
  change(config);
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-assistant-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const app = render(createElement(App, { session, version: 'test', showBanner: false }), {
    ...{ stdin, stdout, debug: true, patchConsole: false, exitOnCtrlC: false },
  });
  const last = () => (frames.at(-1) ?? '').replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
  const type = async (line: string) => {
    stdin.write(line);
    await until(() => last().includes(line), line);
    stdin.write('\r');
  };
  return { app, stdin, last, type };
}

/**
 * Waits until a key counts as pressed for the box that is there now: not typed ahead of it, nor held down since the last
 * one. By quail's clock, which leaves out the time a busy Mac has it stand still.
 */
async function letGo() {
  const now = () => performance.now() - stoodStill();
  const end = now() + LET_GO_MS + 100;
  while (now() < end) await wait(20);
}

describe('what quail did in a chat', { timeout: 30_000 }, () => {
  // A chat is offered the Mac's reminders only on a Mac.
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  beforeEach(() => Object.defineProperty(process, 'platform', { value: 'darwin' }));
  afterEach(() => platform && Object.defineProperty(process, 'platform', platform));

  it('has on its row what to type to take it back, and that takes it back', async () => {
    const added = standIn('reminder.add');
    const undone = vi.fn(async () => 'undone' as const);
    added.undo = undone;
    fake.responder = (req: FakeRequest): Reply => {
      if (!req.tools?.some((t) => t.function.name === 'reminders')) return { content: 'A title' };
      if (req.messages.some((m) => m.role === 'tool')) return { content: 'It is on your list.' };
      const args = { action: 'add', title: 'Milk', list: 'Quail' };
      return { tool_calls: [{ function: { name: 'reminders', arguments: args } }] };
    };
    const { app, stdin, last, type } = open();
    await type('add milk to my reminders');
    await until(() => last().includes('Do you want to proceed?'), 'the approval');
    await letGo();
    stdin.write('1');
    await until(() => last().includes('It is on your list.'), 'the end of the turn');
    const [, id] = /undo: \/assistant back (\d+)/.exec(last()) ?? [];
    expect(added.did).toHaveLength(1);
    await type(`/assistant back ${id}`);
    await until(() => last().includes('Put back: Add a reminder: Milk.'), 'the word about it');
    expect(undone).toHaveBeenCalledOnce();
    expect(stateOf(Number(id))).toBe('undone');
    app.unmount();
  });
});

describe('/assistant while a turn runs', { timeout: 30_000 }, () => {
  it('asks in its box, and gives way to the question of the turn without losing its own', async () => {
    let ask = () => {};
    const asking = new Promise<void>((resolve) => {
      ask = resolve;
    });
    fake.responder = (req: FakeRequest): Reply => {
      if (!req.tools?.some((t) => t.function.name === 'ask_user')) return { content: 'A title' };
      if (req.messages.some((m) => m.role === 'tool')) return { content: 'Thank you.' };
      const args = { question: 'Which day?', options: ['Tuesday', 'Friday'] };
      return { until: asking, tool_calls: [{ function: { name: 'ask_user', arguments: args } }] } as Reply;
    };
    const card = propose(mail());
    const { app, stdin, last, type } = open();
    await until(() => last().includes('1 waiting'), 'the status line');
    await type('plan my week');
    await until(() => fake.requests.some((r) => r.tools?.length), 'the turn');
    await type(`/assistant yes ${card.id}`);
    await until(() => last().includes('2. Do it'), 'the card');
    expect(last()).toContain('Yes, Thursday.');

    ask();
    await until(() => last().includes('Which day?'), 'the question of the turn');
    expect(last()).not.toContain('2. Do it');
    await letGo();
    stdin.write('2');
    await until(() => last().includes('2. Do it'), 'the card again');
    expect(stateOf(card.id)).toBe('waiting');
    expect(sent.asked).toEqual([]);

    await letGo();
    stdin.write('2');
    await until(() => stateOf(card.id) === 'done', 'the mail');
    expect(store.readEffect(card.id)).toMatchObject({ decidedBy: 'owner', decidedOn: 'terminal' });
    expect(sent.did).toHaveLength(1);
    await until(() => last().includes('Thank you.'), 'the end of the turn');
    app.unmount();
  });

  it('says that a yes is being done and what quitting does, and /assistant names it meanwhile', async () => {
    let finish = () => {};
    const isOver = new Promise<void>((resolve) => (finish = resolve));
    const { act } = sent;
    sent.act = async (e, o) => {
      await isOver;
      return act(e, o);
    };
    const card = propose(mail());
    const { app, stdin, last, type } = open();
    await type(`/assistant yes ${card.id}`);
    await until(() => last().includes('2. Do it'), 'the card');
    await letGo();
    stdin.write('2');
    await until(() => last().includes('Quail is working on it. This can take up to 1 minute.'), 'the word about it');
    expect(last().replace(/\s+/g, ' ')).toContain('Quitting quail stops it');
    expect(stateOf(card.id)).toBe('sending');
    await type('/assistant');
    // The lists have no headings on a screen this short, so what is said beside the row has to do.
    await until(() => /Send a mail to ana@example\.com +begun at \d\d:\d\d/.test(last()), 'the list');
    stdin.write('\x1b');
    finish();
    await until(() => last().includes('Done: Send a mail to'), 'what came of it');
    expect(stateOf(card.id)).toBe('done');
    app.unmount();
  });

  it('does nothing for Enter and for Esc', async () => {
    const card = propose(mail());
    const { app, stdin, last, type } = open();
    for (const key of ['\r', '\x1b']) {
      await type(`/assistant yes ${card.id}`);
      await until(() => last().includes('2. Do it'), 'the card');
      await letGo();
      stdin.write(key);
      await until(() => !last().includes('2. Do it'), 'the end of the box');
    }
    expect(stateOf(card.id)).toBe('waiting');
    expect(sent.asked).toEqual([]);
    app.unmount();
  });
});

describe('two boxes at a time', { timeout: 30_000 }, () => {
  it('the second /tell-me-when asks once the first is answered, and a yes to one is no yes to the other', async () => {
    let answer = () => {};
    const asked = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let end = () => {};
    const turn = new Promise<void>((resolve) => {
      end = resolve;
    });
    fake.responder = (req: FakeRequest): Reply => {
      const text = JSON.stringify(req.messages);
      if (!text.includes('Their words')) return { until: turn, content: 'Hello.' } as Reply;
      const form = { about: 'mail', who: '', when: 'soon', every: false, by: '' };
      return { until: asked, content: JSON.stringify(form) } as Reply;
    };
    const { app, stdin, last, type } = open((config) => {
      config.assistant.initiative = true;
      config.sources.mail = true;
      config.mail.address = 'me@example.com';
    });
    await type('hello');
    await until(() => fake.requests.length > 0, 'the turn');
    await type('/tell-me-when the first invoice comes');
    await type('/tell-me-when the second invoice comes');
    await until(
      () => fake.requests.filter((r) => JSON.stringify(r).includes('Their words')).length === 2,
      'both asked',
    );
    answer();
    await until(() => last().includes('Your words:'), 'the first box');
    await wait(300);
    const one = /the (first|second) invoice comes"/.exec(last())?.[1];
    const other = one === 'first' ? 'second' : 'first';
    await letGo();
    stdin.write('\x1b[B');
    await wait(50);
    stdin.write('\r');
    await until(() => last().includes(`Your words: "the ${other} invoice comes"`), 'the other box');
    expect(openWants().map(({ words }) => words)).toEqual([`the ${one} invoice comes`]);
    await letGo();
    stdin.write('\r');
    await until(() => last().includes('Quail watches for nothing new.'), 'the word about the second');
    expect(openWants()).toHaveLength(1);
    end();
    app.unmount();
  });
});
