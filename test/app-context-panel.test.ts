import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Conversation } from '../src/agent/conversation';
import { type Config, DEFAULTS } from '../src/config';
import type * as ModelList from '../src/interaction/modellist';
import { createSession } from '../src/modes';
import type * as Store from '../src/store/db';
import { saveSession } from '../src/store/db';
import { App } from '../src/ui/app';
import { KEYS_PAUSE_MS } from '../src/ui/keyinput';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { NO_LOCAL_SERVER, watchWrites } from './helpers';

/*
 * /context in the running terminal app: the panel takes the keys where the /model picker does, in place of the prompt
 * box, prints nothing into the transcript, and leaves a running turn and a waiting approval alone. Then the lists that
 * take a while to come (/model's, a search's), which must not open over a turn that started meanwhile.
 */
const fake = new FakeOllama();

/** What /model's list and a search wait for: nothing, unless a test holds them back, as a slow catalogue would. */
const list = vi.hoisted(() => ({ held: Promise.resolve() as Promise<void> }));
vi.mock('../src/interaction/modellist', async (original) => {
  const real = await original<typeof ModelList>();
  return {
    ...real,
    listModelChoices: async (...args: Parameters<typeof real.listModelChoices>) => {
      await list.held;
      return real.listModelChoices(...args);
    },
  };
});
vi.mock('../src/store/db', async (original) => {
  const real = await original<typeof Store>();
  return {
    ...real,
    searchSessions: async (...args: Parameters<typeof real.searchSessions>) => {
      await list.held;
      return real.searchSessions(...args);
    },
  };
});

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-context-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
});

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const ESC = '\x1b';
const CTRL_C = '\x03';
const FOOTER = '↑↓ select · enter details · s summarize now · esc close';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/**
 * The app in `mode` at a terminal size, with ways to press keys and read the last frame without its colours. `press`
 * types `keys` in the very write that first shows `on`, as a key already on its way to the terminal would arrive.
 */
function app(
  o: { mode?: 'chat' | 'code'; columns?: number; rows?: number; press?: { on: string; keys: string } } = {},
) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = o.columns ?? 120;
  stdout.rows = o.rows ?? 40;
  let frame = '';
  const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  let press = o.press;
  watchWrites(stdout, (chunk) => {
    frame = chunk;
    if (press && plain().includes(press.on)) {
      stdin.push(press.keys);
      press = undefined;
    }
  });
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: NO_LOCAL_SERVER,
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', code: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-context-cwd-'));
  writeFileSync(join(cwd, 'a.txt'), 'v1\n');
  const session = createSession({ config, mode: o.mode ?? 'chat', cwd, model: 'small' });
  const ink = render(createElement(App, { session, version: 'test', fullscreen: true }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const send = async (keys: string) => {
    stdin.push(keys);
    await wait(60);
  };
  const type = async (line: string) => {
    await send(line);
    await until(() => plain().includes(`› ${line}`), `${line} in the prompt box`);
    await send('\r');
  };
  /** The prompt box is up, and so takes keys. */
  const ready = (placeholder: string) => until(() => plain().includes(placeholder), 'the prompt');
  return { session, plain, ready, send, type, stop: () => ink.unmount() };
}

describe('/context in the terminal app', { timeout: 30_000 }, () => {
  it.each([
    [120, 40],
    [80, 24],
  ])('opens the panel at %i×%i inside the screen, and prints nothing', async (columns, rows) => {
    const a = app({ columns, rows });
    try {
      await a.ready('Message quail');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel');
      const lines = a.plain().split('\n');
      expect(lines.length).toBeLessThanOrEqual(rows + 1);
      for (const shown of ['usable tokens', '❯ █ System prompt', 'Compaction buffer', 'quail summarizes older turns'])
        expect(a.plain()).toContain(shown);
      expect(a.plain()).not.toContain('/compact` summarizes');
      expect(a.session.conversation.view.messages).toEqual([]);
      await a.send('\r');
      await until(() => a.plain().includes('Context: System prompt'), 'the parts');
      await a.send(ESC);
      await until(() => a.plain().includes(FOOTER), 'the overview again');
      await a.send(ESC);
      await until(() => !a.plain().includes(FOOTER), 'the panel to close');
      // The prompt has the keys again.
      await a.send('hello');
      await until(() => a.plain().includes('hello'), 'the text in the prompt');
    } finally {
      a.stop();
    }
  });

  // Ink listens in an effect that runs after the frame is written, so these keys went to the prompt the panel had just
  // replaced: Enter and ↓ were lost, and the text was typed behind the panel (#345).
  it('takes a key pressed the moment it shows', async () => {
    const enter = app({ press: { on: FOOTER, keys: '\r' } });
    const down = app({ press: { on: FOOTER, keys: DOWN } });
    const text = app({ press: { on: FOOTER, keys: 'zzz' } });
    try {
      for (const a of [enter, down, text]) {
        await a.ready('Message quail');
        await a.type('/context');
      }
      await until(() => enter.plain().includes('Context: System prompt'), 'the parts');
      await until(() => /❯ . Tool/.test(down.plain()), 'the second row');
      await until(() => text.plain().includes(FOOTER), 'the panel');
      await text.send(ESC);
      await until(() => !text.plain().includes(FOOTER), 'the panel to close');
      expect(text.plain()).not.toContain('zzz');
    } finally {
      for (const a of [enter, down, text]) a.stop();
    }
  });

  // Ink listens for a paste in the same kind of effect. The prompt box has no hook of its own for it: the one its keys
  // go through makes React run every waiting effect, the paste's too.
  it('keeps a paste out of the prompt behind it from the moment it shows', async () => {
    const a = app({ press: { on: FOOTER, keys: '\x1b[200~pasted text\x1b[201~' } });
    try {
      await a.ready('Message quail');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel');
      await a.send(ESC);
      await until(() => !a.plain().includes(FOOTER), 'the panel to close');
      expect(a.plain()).not.toContain('pasted text');
      // The prompt takes a paste again.
      await a.send('\x1b[200~second paste\x1b[201~');
      await until(() => a.plain().includes('second paste'), 'the paste in the prompt');
    } finally {
      a.stop();
    }
  });

  it('closes on ctrl+c without arming the exit, and keeps typed keys from the prompt while open', async () => {
    const a = app();
    try {
      await a.ready('Message quail');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel');
      await a.send('zzz');
      expect(a.plain()).not.toContain('zzz');
      await a.send(CTRL_C);
      await until(() => !a.plain().includes(FOOTER), 'the panel to close');
      expect(a.plain()).not.toMatch(/again to (quit|exit)/i);
    } finally {
      a.stop();
    }
  });

  it('leaves a running turn alone, and gives way to an approval so one Enter cannot answer it', async () => {
    const { until: panelOpen, release: callNow } = held();
    fake.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      if (req.messages.some((m) => m.role === 'tool')) return { content: 'All done.' };
      return {
        content: 'Making it now.',
        tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch made.txt' } } }],
        until: panelOpen,
      };
    };
    const a = app({ mode: 'code' });
    try {
      await a.ready('Ask quail to build');
      await a.type('make it');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel mid-turn');
      await a.send(DOWN);
      await a.send(UP);
      callNow();
      await until(() => a.plain().includes('touch made.txt') && !a.plain().includes(FOOTER), 'the approval');
      // The box takes no answer this soon after it appears, for the keys that were already on their way.
      await wait(APPROVAL_GRACE_MS + 50);
      await a.send('y');
      await until(() => a.plain().includes('All done.'), 'the turn to finish');
      // The panel comes back as it was once the approval is answered.
      expect(a.plain()).toContain(FOOTER);
      await a.send(ESC);
      await until(() => !a.plain().includes(FOOTER), 'the panel to close');
    } finally {
      a.stop();
    }
  });

  describe('s, which summarizes', () => {
    const FACTS = '{"task":"the birds","constraints":[],"decisions":[],"files":[],"progress":"talking"}';
    const isSummary = (r: { messages: { content: string }[] }) => r.messages.at(-1)!.content.startsWith('[compaction]');
    const summaries = () => fake.requests.filter(isSummary).length;
    /** The panel over a conversation with turns that a summary can take out, up long enough to take letters. */
    async function overLongChat(summary: Partial<ReturnType<typeof held>> = {}) {
      const a = app();
      const turn = (n: number) => [
        { role: 'user', content: `question ${n}` },
        { role: 'assistant', content: 'lorem ipsum '.repeat(6000) },
      ];
      a.session.conversation = Conversation.load({ messages: [1, 2, 3].flatMap(turn) });
      fake.responder = (r) => (isSummary(r) ? { content: FACTS, until: summary.until } : { content: 'T' });
      await a.ready('Message quail');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel');
      return a;
    }

    it('closes the panel and summarizes once, though the key is held, and types nothing', async () => {
      const summary = held();
      const a = await overLongChat(summary);
      try {
        await wait(KEYS_PAUSE_MS + 50);
        for (const s of 's'.repeat(12)) await a.send(s);
        await until(() => summaries() === 1, 'the summary to be asked for');
        expect(a.plain()).not.toContain(FOOTER);
        expect(a.plain()).not.toMatch(/› s/);
        summary.release();
        await until(() => a.plain().includes('Conversation summarized'), 'the summary');
        expect(summaries()).toBe(1);
        expect(a.plain()).not.toContain('/compact has to wait');
      } finally {
        summary.release();
        a.stop();
      }
    });

    it('is not taken from words still being typed as the panel comes up', async () => {
      const a = await overLongChat();
      try {
        for (const letter of 'as so') await a.send(letter);
        await wait(100);
        expect(a.plain()).toContain(FOOTER);
        expect(summaries()).toBe(0);
      } finally {
        a.stop();
      }
    });

    it.each(['please', 'so'])('is not taken from “%s”, typed after a rest', async (word) => {
      const a = await overLongChat();
      try {
        await wait(KEYS_PAUSE_MS + 50);
        for (const letter of word) await a.send(letter);
        await wait(KEYS_PAUSE_MS + 200);
        expect(a.plain()).toContain(FOOTER);
        expect(summaries()).toBe(0);
        // By itself it counts again.
        await a.send('s');
        await until(() => summaries() === 1, 'the summary to be asked for');
      } finally {
        a.stop();
      }
    });

    it('is not taken from a word whose next letter is read late, as quail stood still', async () => {
      const a = await overLongChat();
      try {
        await wait(KEYS_PAUSE_MS + 50);
        await a.send('s');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, KEYS_PAUSE_MS + 200);
        // What was due meanwhile runs first, then the terminal is read.
        await wait(20);
        await a.send('o');
        await wait(KEYS_PAUSE_MS + 200);
        expect(a.plain()).toContain(FOOTER);
        expect(summaries()).toBe(0);
      } finally {
        a.stop();
      }
    });

    it('says what /compact says when there is nothing to summarize', async () => {
      const a = app();
      try {
        await a.ready('Message quail');
        await a.type('/context');
        await until(() => a.plain().includes(FOOTER), 'the panel');
        await wait(KEYS_PAUSE_MS + 50);
        await a.send('s');
        await until(() => a.plain().includes('Nothing to compact yet'), 'the sentence');
        expect(a.plain()).not.toContain(FOOTER);
      } finally {
        a.stop();
      }
    });

    it('only says why while quail works', async () => {
      const answer = held();
      const a = app();
      fake.responder = (r) =>
        r.messages.at(-1)?.content.includes('and the garden')
          ? { first: 'Digging', content: ' now.', until: answer.until }
          : { content: 'T' };
      try {
        await a.ready('Message quail');
        await a.type('and the garden');
        await until(() => a.plain().includes('Digging'), 'the turn to run');
        await a.type('/context');
        await until(() => a.plain().includes(FOOTER), 'the panel');
        await wait(KEYS_PAUSE_MS + 50);
        await a.send('s');
        const why = "quail is working. Summarize when it's done.";
        await until(() => a.plain().includes(why), 'why not');
        expect(a.plain()).toContain(FOOTER);
        answer.release();
        await until(() => !a.plain().includes(why), 'the turn to end');
        expect(summaries()).toBe(0);
      } finally {
        answer.release();
        a.stop();
      }
    });
  });

  it('gives way to the /model picker when its slow list arrives, so one key never moves both', async () => {
    let arrive = () => {};
    list.held = new Promise((r) => {
      arrive = r;
    });
    const a = app();
    try {
      await a.ready('Message quail');
      await a.type('/model');
      await a.type('/context');
      await until(() => a.plain().includes(FOOTER), 'the panel');
      arrive();
      await until(() => a.plain().includes('Choose a model'), 'the picker');
      expect(a.plain()).not.toContain(FOOTER);
      await a.send(ESC);
      await until(() => !a.plain().includes('Choose a model'), 'the picker to close');
      expect(a.plain()).not.toContain(FOOTER);
    } finally {
      list.held = Promise.resolve();
      a.stop();
    }
  });
});

describe('a list that comes after the owner went on', { timeout: 30_000 }, () => {
  it.each([
    ['/sessions kitchen', 'Sessions mentioning'],
    ['/model', 'Choose a model'],
  ])('%s opens nothing over the turn of a message sent meanwhile, and says how to ask again', async (line, title) => {
    saveSession({ id: 'old', mode: 'chat', model: 'small', title: 'The kitchen', cwd: '/x' }, [
      { role: 'user', content: 'hello' },
    ]);
    const slow = held();
    list.held = slow.until;
    const { until: read, release: answer } = held();
    fake.responder = (req) =>
      req.messages.at(-1)?.content.includes('and the garden')
        ? { first: 'Digging', content: ' now.', until: read }
        : { content: 'T' };
    const a = app();
    try {
      await a.ready('Message quail');
      await a.type(line);
      await a.type('and the garden');
      await until(() => a.plain().includes('Digging'), 'the turn to run');
      slow.release();
      await until(() => a.plain().includes(`before ${line.split(' ')[0]} could finish`), 'the sentence');
      expect(a.plain()).not.toContain(title);
      answer();
      await until(() => a.plain().includes('Message quail'), 'the turn to end');
      await a.type(line);
      await until(() => a.plain().includes(title), 'the list, asked for again');
    } finally {
      list.held = Promise.resolve();
      a.stop();
    }
  });
});
