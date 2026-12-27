import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Ready from '../src/agent/ready';
import { type Config, DEFAULTS } from '../src/config';
import type * as Commands from '../src/custom/commands';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type * as ModelList from '../src/interaction/modellist';
import { stripContext } from '../src/interaction/strip';
import { DEFAULT_PROVIDERS, setProviders } from '../src/llm/providers';
import type * as Capture from '../src/memory/capture';
import { createSession } from '../src/modes';
import { commandsDir } from '../src/paths';
import { trustProject } from '../src/settings';
import { deleteMemory, loadSessionById, saveSession } from '../src/store/db';
import { activeRecords, capturedUpto } from '../src/store/memory';
import { App } from '../src/ui/app';
import { FakeOllama, type FakeRequest } from './fake-ollama';
import { typedMessage, WAIT_FOR_GO, watchWrites } from './helpers';
import { WAITS_FOR_GATE } from './shell-gate';

/*
 * Slash commands in the running terminal app, for what the page has to match (test/desktop-commands.test.ts): what a
 * stopped turn leaves behind, what can be typed while an approval waits, and what a choice made mid-turn does.
 */
const fake = new FakeOllama();

/** What /model's list waits for before it is read: nothing, unless a test holds it back as a slow catalogue would. */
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

/** What a message with these words waits for before it is ready, as one with a picture waits for the vision check. */
const check = vi.hoisted(() => ({ words: '', held: Promise.resolve() as Promise<void> }));
vi.mock('../src/agent/ready', async (original) => {
  const real = await original<typeof Ready>();
  return {
    ...real,
    readyMessage: async (...args: Parameters<typeof real.readyMessage>) => {
      if (check.words && args[1].text === check.words) await check.held;
      return real.readyMessage(...args);
    },
  };
});

/** What a custom command waits for, and what happens as a turn ends, just before the next in the queue starts. */
const slow = vi.hoisted(() => ({ held: Promise.resolve() as Promise<void>, turnEnds: () => {} }));
vi.mock('../src/custom/commands', async (original) => {
  const real = await original<typeof Commands>();
  return {
    ...real,
    expandCommand: async (...args: Parameters<typeof real.expandCommand>) => {
      await slow.held;
      return real.expandCommand(...args);
    },
  };
});
vi.mock('../src/memory/capture', async (original) => {
  const real = await original<typeof Capture>();
  return {
    ...real,
    scheduleCapture: (...args: Parameters<typeof real.scheduleCapture>) => {
      slow.turnEnds();
      return real.scheduleCapture(...args);
    },
  };
});

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-commands-'));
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

/** The project folders of the apps a test opened. */
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) writeFileSync(join(folder, 'go'), ''); // what a failed test left waiting
});

const ESC = '\x1b';
const CTRL_C = '\x03';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The longest answers here take 9 seconds to stream, and on CI the tests with one came to 10. */
async function until(check: () => boolean, what: string, ms = 20_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

/** The app in a code project, with ways to press keys and read the last frame without its colours. */
async function app(memory: Partial<Config['memory']> = {}) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.columns = 120;
  stdout.rows = 40;
  let frame = '';
  watchWrites(stdout, (chunk) => {
    frame = chunk;
  });
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: true,
    checks: { ...DEFAULTS.checks, auto: 'off', lspDiagnostics: false },
    local: { ...DEFAULTS.local, start: false, port: 9 },
    memory: { ...DEFAULTS.memory, capture: 'off', ...memory },
    models: { ...DEFAULTS.models, chat: 'small', code: 'small', fast: 'small', heavy: 'small' },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-commands-cwd-'));
  folders.push(cwd);
  writeFileSync(join(cwd, 'a.txt'), 'v1\n');
  const session = createSession({ config, mode: 'code', cwd, model: 'small' });
  let current = session;
  const onSession = (next: typeof session) => {
    current = next;
  };
  const ink = render(createElement(App, { session, version: 'test', fullscreen: true, onSession }), {
    stdin,
    stdout,
    debug: true,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const plain = () => frame.replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const send = async (keys: string) => {
    stdin.push(keys);
    await wait(60);
  };
  const type = async (line: string) => {
    await send(line);
    await until(() => plain().includes(`› ${line}`), `${line} in the prompt box`);
    await send('\r');
  };
  await until(() => plain().includes('›'), 'the prompt');
  await wait(200);
  const read = (file: string) => readFileSync(join(cwd, file), 'utf8').trim();
  /** The conversation on screen, which a switch of mode or /resume replaces. */
  const now = () => current;
  /** Whether quail has left. */
  let left = false;
  void ink.waitUntilExit().then(() => {
    left = true;
  });
  return { session, now, plain, read, send, type, left: () => left, stop: () => ink.unmount() };
}

type RunningApp = Awaited<ReturnType<typeof app>>;

/** Something the app waits for, and the way to let it come. */
function held() {
  let go = () => {};
  const until = new Promise<void>((r) => {
    go = r;
  });
  return { until, go: () => go() };
}

/** A turn that changed a.txt from v1 to v2, so there is something to rewind. */
async function edited(a: RunningApp) {
  a.session.auto = true;
  const calls = [
    { name: 'read_file', arguments: { path: 'a.txt' } },
    { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'v1', new_string: 'v2' } },
  ];
  fake.script = [...calls.map((call) => ({ tool_calls: [{ function: call }] })), { content: 'Edited it.' }];
  await a.type('first change');
  await until(() => a.plain().includes('Edited it.'), 'the edit');
  await wait(400);
}

/** What the owner's messages were in request `n`. */
const userTexts = (n: number) =>
  fake.requests[n].messages.filter((m) => m.role === 'user').map((m) => stripContext(m.content));

describe('the terminal, for what the page has to match', { timeout: 30_000 }, () => {
  it('runs a queued message straight after a stop, so /clear leaves nothing to run, and /output starts empty', async () => {
    const a = await app();
    try {
      fake.script = [
        { tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }] },
        { content: 'Working. '.repeat(200), delayMs: 20 },
        { content: 'Answer to the queued one.' },
        { content: 'New talk.' },
      ];
      await a.type('long one');
      await until(() => fake.requests.length === 2, 'the long answer to start');
      await a.type('queued one');
      await a.send(ESC);
      await until(() => a.plain().includes('Answer to the queued one.'), 'the queued message to run');
      await a.type('/clear');
      await until(() => !a.plain().includes('Answer to the queued one.'), '/clear');
      await a.type('/output');
      await until(() => a.plain().includes('No tool output yet'), '/output to say there is none');
      await a.type('new talk');
      await until(() => a.plain().includes('New talk.'), 'the new answer');
      await wait(100);
      expect(fake.requests).toHaveLength(4);
      expect(userTexts(3)).toEqual(['new talk']);
    } finally {
      a.stop();
    }
  });

  it('takes no command while an approval waits: the card has the keys, so /auto and /plan change nothing', async () => {
    const a = await app();
    try {
      fake.script = [
        { tool_calls: [{ function: { name: 'run_command', arguments: { command: 'touch made' } } }] },
        { content: 'Left it.' },
      ];
      await a.type('make a file');
      await until(() => a.plain().includes('touch made') && a.plain().includes('Yes'), 'the approval');
      await wait(200); // the card takes the keys in an effect, after the first frame that shows it
      await a.send('/auto on');
      await a.send('/plan on');
      expect(a.plain()).not.toContain('/auto on');
      expect(a.plain()).not.toContain('/plan on');
      expect([a.session.auto, a.session.planMode]).toEqual([false, false]);
      expect(fake.requests).toHaveLength(1);
    } finally {
      await a.send(CTRL_C); // answers no, and stops the turn
      a.stop();
    }
  });

  it('lists its own keys in /help', async () => {
    const a = await app();
    try {
      await a.type('/help');
      await until(() => a.plain().includes('ctrl+r'), 'the shortcuts');
      expect(a.plain()).toContain('!cmd');
      expect(a.plain()).toContain('ctrl+p find any action');
    } finally {
      a.stop();
    }
  });
});

describe("the owner's own commands in the terminal (#352)", { timeout: 30_000 }, () => {
  it('runs one on the model and thinking its file names, queued or not, then gives the conversation its own back', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(
      join(commandsDir(), 'recipe.md'),
      '---\nmodel: big\nthink: true\n---\nWrite a recipe for: $ARGUMENTS',
    );
    const a = await app();
    try {
      a.session.think = false;
      fake.responder = () => ({ content: 'Whisking. '.repeat(20), delayMs: 20 });
      await a.type('/recipe pancakes');
      await until(() => fake.requests.length === 1, 'the command to ask the model');
      await a.type('/recipe crepes');
      await a.type('thanks');
      await until(() => fake.requests.length === 3, 'the queue to run');
      await until(() => a.plain().includes('Ask quail to build'), 'the last turn to end');
      expect(fake.requests.map((r) => [r.model, r.think])).toEqual([
        ['big', true],
        ['big', true],
        ['small', false],
      ]);
      expect(a.plain()).toContain('/recipe pancakes');
      expect(a.plain()).not.toContain('Write a recipe for');
      // Reopened after a command, the conversation comes up on its own model, not on the command's.
      await a.type('/recipe waffles');
      await until(() => fake.requests.length === 4, 'the command to ask the model');
      await until(() => a.plain().includes('Ask quail to build'), 'the command to end');
      expect(loadSessionById(a.session.id)?.model).toBe('small');
      // The title and a transcript drawn again (/retry) say what was typed too.
      expect(a.session.title).toBe('/recipe pancakes');
      await a.type('/retry');
      await until(() => fake.requests.length === 5, 'the retry');
      await until(() => a.plain().includes('Ask quail to build'), 'the retry to end');
      expect(a.plain()).toContain('/recipe waffles');
      expect(a.plain()).not.toContain('Write a recipe for');
      // It is the same turn again, so it runs on the command's model and thinking (#500).
      expect(fake.requests.slice(3).map((r) => [r.model, r.think])).toEqual([
        ['big', true],
        ['big', true],
      ]);
      expect([a.session.model, a.session.think]).toEqual(['small', false]);
    } finally {
      a.stop();
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });

  it('Esc ends a command’s turn also while Ollama is asked where its model runs', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'recipe.md'), '---\nmodel: slow-to-say\n---\nWrite a recipe for: $ARGUMENTS');
    const a = await app();
    try {
      a.session.egress.note('read a secret (.env)');
      a.session.whereLimitMs = 60_000; // so only Esc can end the wait
      const asked = held();
      const answer = held();
      const learn = a.session.learnWhereModelsRun.bind(a.session);
      vi.spyOn(a.session, 'learnWhereModelsRun').mockImplementation((signal) => {
        asked.go();
        return learn(signal);
      });
      fake.listing = answer.until;
      await a.type('/recipe pancakes');
      await asked.until;
      await a.send(ESC);
      await until(() => a.plain().includes('Ask quail to build'), 'the turn to end', 5000);
      expect(a.plain()).not.toContain('This command runs on');
      expect(fake.requests).toEqual([]);
      answer.go();
    } finally {
      a.stop();
    }
  });

  it('keeps the conversation on its own model once it read a secret, and says why (#500)', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'outline.md'), '---\nmodel: hosted/m1\n---\nOutline $ARGUMENTS');
    setProviders({ ...DEFAULT_PROVIDERS, hosted: { baseUrl: 'https://hosted.example/v1', apiKey: 'test-key' } });
    const real = globalThis.fetch;
    const away = vi.fn(async () => Response.json({ error: { message: 'no test asks a provider' } }, { status: 500 }));
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      return url.startsWith('https://hosted.example') ? away() : real(input, init);
    });
    const a = await app();
    try {
      a.session.egress.note('read a secret (.env)');
      fake.responder = () => ({ content: 'Planned.' });
      await a.type('/outline the garden');
      await until(() => a.plain().includes('Planned.'), 'the answer');
      expect(a.plain().replace(/\s+/g, ' ')).toContain(
        'This command runs on small, not on hosted/m1: this conversation read a',
      );
      expect(fake.requests.map((r) => r.model)).toEqual(['small']);
      expect(away).not.toHaveBeenCalled();
    } finally {
      a.stop();
      vi.unstubAllGlobals();
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
      setProviders(DEFAULT_PROVIDERS);
    }
  });

  it('counts what a slow shell part read where its text goes, and a switch waits for it (#546)', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'slow.md'), `Check this: !\`${WAIT_FOR_GO}; cat .env\``);
    const a = await app();
    try {
      writeFileSync(join(a.session.cwd, '.env'), 'KEY=abc\n');
      fake.responder = () => ({ content: 'Checked.' });
      const { id } = a.session;
      await a.type('/slow');
      for (const line of ['/clear', '/chat', '/resume']) {
        await a.type(line);
        await until(() => a.plain().includes(`${line} has to wait until quail is done`), `${line} to be refused`);
      }
      expect([a.now(), a.session.id]).toEqual([a.session, id]);
      expect(a.session.egress.taint).toBeUndefined();
      writeFileSync(join(a.session.cwd, 'go'), '');
      await until(() => fake.requests.length === 1, 'the command to ask the model');
      expect(JSON.stringify(fake.requests[0].messages)).toContain('KEY=abc');
      expect(a.session.egress.taint).toBe('ran a command that reads .env (an environment file)');
    } finally {
      a.stop();
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });

  it.each(['before', 'during'])(
    'a slow command typed %s a turn neither runs beside it nor waits for ever',
    async (typed) => {
      vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
      mkdirSync(commandsDir(), { recursive: true });
      writeFileSync(join(commandsDir(), 'slow.md'), `Check this: !\`${WAIT_FOR_GO}; echo done\``);
      const a = await app();
      try {
        fake.responder = () => ({ content: `${'Working on it. '.repeat(60)}All done.`, delayMs: 50 });
        if (typed === 'before') await a.type('/slow');
        await a.type('a message meanwhile');
        if (typed === 'during') {
          await until(() => fake.requests.length === 1, 'the message to be sent');
          await a.type('/slow');
          await until(() => /All\s+done\./.test(a.plain()), 'the end of its turn');
        } else expect(fake.requests).toEqual([]);
        writeFileSync(join(a.session.cwd, 'go'), '');
        await until(() => fake.requests.length === 2, 'both to be sent');
        const sent = JSON.stringify(fake.requests[1].messages);
        const [first, second] =
          typed === 'before' ? ['Check this: ', 'a message meanwhile'] : ['a message meanwhile', 'Check this: '];
        expect(sent).toMatch(new RegExp(`${first}.*All done\\..*${second}`));
      } finally {
        a.stop();
        vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
      }
    },
  );

  it.each(['before', 'during'])(
    'a message still being checked, typed %s a turn, neither runs beside it nor waits for ever',
    async (typed) => {
      const a = await app();
      const picture = held();
      Object.assign(check, { words: 'look at this', held: picture.until });
      try {
        fake.responder = () => ({ content: `${'Working on it. '.repeat(60)}All done.`, delayMs: 50 });
        if (typed === 'before') await a.type('look at this');
        await a.type('a message meanwhile');
        if (typed === 'during') {
          await until(() => fake.requests.length === 1, 'the message to be sent');
          await a.type('look at this');
          await until(() => /All\s+done\./.test(a.plain()), 'the end of its turn');
        } else expect(fake.requests).toEqual([]);
        picture.go();
        await until(() => fake.requests.length === 2, 'both to be sent');
        const [first, second] =
          typed === 'before' ? ['look at this', 'a message meanwhile'] : ['a message meanwhile', 'look at this'];
        expect(JSON.stringify(fake.requests[1].messages)).toMatch(new RegExp(`${first}.*All done\\..*${second}`));
      } finally {
        check.words = '';
        a.stop();
      }
    },
  );

  it.each(['/retry', '/edit'])('a message typed while the hook of %s runs waits behind it', async (line) => {
    const a = await app();
    // Outside the project: /retry would take the files the hook makes there for the owner's.
    const gate = mkdtempSync(join(tmpdir(), 'quail-app-commands-gate-'));
    try {
      fake.responder = () => ({ content: 'Answered.' });
      await a.type('the question');
      await until(() => a.plain().includes('Answered.'), 'the first answer');
      await until(() => a.plain().includes('Ask quail to build'), 'its end');
      const waits = `if grep -q "the question"; then cd '${gate}'; touch asked; ${WAIT_FOR_GO}; fi`;
      a.session.settings.hooks.push({ event: 'UserPromptSubmit', command: waits });
      fake.responder = () => ({ content: `${'Working on it. '.repeat(10)}All done.`, delayMs: 50 });
      await a.type(line);
      if (line === '/edit') {
        await until(() => a.plain().includes('Editing message 1'), 'the message in the box');
        await wait(LET_GO_MS); // or it would be the Enter that ran /edit, still held down
        await a.send('\r');
      }
      await until(() => existsSync(join(gate, 'asked')), 'the hook');
      await a.type('a message meanwhile');
      expect(fake.requests).toHaveLength(1);
      writeFileSync(join(gate, 'go'), '');
      await until(() => fake.requests.length === 3, 'both to be sent');
      expect(userTexts(1)).toEqual(['the question']);
      expect(userTexts(2)).toEqual(['the question', 'a message meanwhile']);
      expect(JSON.stringify(fake.requests[2].messages)).toMatch(/the question.*All done\..*a message meanwhile/);
    } finally {
      writeFileSync(join(gate, 'go'), '');
      a.stop();
    }
  });

  it('a command that is sent again waits for its hook under the line that was typed, not under its whole prompt', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'recipe.md'), 'Long house rules for $ARGUMENTS');
    const gate = mkdtempSync(join(tmpdir(), 'quail-app-commands-gate-'));
    const a = await app();
    try {
      fake.responder = () => ({ content: 'Answered.' });
      await a.type('/recipe crepes');
      await until(() => a.plain().includes('Answered.'), 'the first answer');
      await until(() => a.plain().includes('Ask quail to build'), 'its end');
      a.session.settings.hooks.push({ event: 'UserPromptSubmit', command: `cd '${gate}'; ${WAIT_FOR_GO}` });
      await a.type('/retry');
      await until(() => a.plain().includes('running your hooks'), 'the retry to wait on screen');
      expect(a.plain()).toContain('running your hooks: /recipe crepes');
      expect(a.plain()).not.toContain('Long house rules');
      writeFileSync(join(gate, 'go'), '');
      await until(() => fake.requests.length === 2, 'it to be sent');
      expect(userTexts(1)).toEqual(['Long house rules for crepes']);
    } finally {
      writeFileSync(join(gate, 'go'), '');
      a.stop();
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });

  it('a slow command ready just as a turn ends does not run beside the message that waited', async () => {
    vi.stubEnv('QUAIL_CONFIG_DIR', mkdtempSync(join(tmpdir(), 'quail-app-commands-own-')));
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'slow.md'), 'Check this !`true`');
    const a = await app();
    const command = held();
    Object.assign(slow, { held: command.until, turnEnds: command.go });
    try {
      // Only the first answer has to last, for the typing; the other two may be short.
      const words = () => 'Working on it. '.repeat(fake.requests.length === 1 ? 40 : 5);
      fake.responder = () => ({ content: `${words()}All done.`, delayMs: 50 });
      await a.type('the first message');
      await until(() => fake.requests.length === 1, 'the first message to be sent');
      await a.type('/slow');
      await a.type('the one that waits');
      await until(() => fake.requests.length === 3, 'all three to be sent');
      const sent = JSON.stringify(fake.requests[2].messages);
      expect(sent).toMatch(/the first message.*All done\..*Check this.*All done\..*the one that waits/);
    } finally {
      Object.assign(slow, { held: Promise.resolve(), turnEnds: () => {} });
      a.stop();
      vi.stubEnv('QUAIL_CONFIG_DIR', undefined);
    }
  });

  it('counts the time and the tools of each turn, and of a `!` command, from its own start', async () => {
    const a = await app();
    try {
      /** What the line above the prompt says of the work that runs. */
      const detail = () => /([^\n(]*)· esc to interrupt/.exec(a.plain())?.[1] ?? '';
      const slow = { content: `${'Working on it. '.repeat(20)}All done.`, delayMs: 50 };
      fake.script = [{ tool_calls: [{ function: { name: 'read_file', arguments: { path: 'a.txt' } } }] }, slow, slow];
      await a.type('the first message');
      await until(() => detail().includes('1 tool'), 'the tool to be counted');
      expect(detail()).toMatch(/\b\ds ·/);
      expect(detail()).not.toMatch(/\dm /);
      await until(() => a.plain().includes('Ask quail to build'), 'the end of the first turn');
      await a.type('the second message');
      await until(() => detail().includes('tokens'), 'the second answer');
      expect(detail()).not.toContain('tool');
      await until(() => a.plain().includes('Ask quail to build'), 'the end of the second turn');
      await a.type('!sleep 1');
      await until(() => detail() !== '', 'the command to run');
      expect(detail()).toMatch(/\b[01]s $/);
    } finally {
      a.stop();
    }
  });

  it('sends nothing to the model a project’s command names until the project is trusted, and says so', async () => {
    const a = await app();
    try {
      mkdirSync(join(a.session.cwd, '.quail', 'commands'), { recursive: true });
      writeFileSync(join(a.session.cwd, '.quail', 'commands', 'ask.md'), '---\nmodel: big\n---\nAnswer $ARGUMENTS');
      fake.responder = () => ({ content: 'Answered.' });
      await a.type('/ask this');
      await until(() => a.plain().includes('Answered.'), 'the answer');
      expect(a.plain()).toContain("/ask ran on this conversation's own model, not on `big`");
      expect(fake.requests.map((r) => r.model)).toEqual(['small']);
      trustProject(a.session.cwd);
      await a.type('/ask this');
      await until(() => fake.requests.length === 2, 'the second question');
      expect(fake.requests.map((r) => r.model)).toEqual(['small', 'big']);
    } finally {
      a.stop();
    }
  });
});

describe('a choice made while quail works, in the terminal (#409)', { timeout: 30_000 }, () => {
  it('/model leaves a running turn on its model', async () => {
    const models = held();
    list.held = models.until;
    const a = await app();
    try {
      await a.type('/model');
      fake.responder = () => ({ content: 'Working on it. '.repeat(60), delayMs: 50 });
      await a.type('hello');
      await until(() => fake.requests.length > 0, 'the turn');
      models.go();
      await until(() => a.plain().includes('quail started working before /model could finish'), 'the refusal');
      expect(a.plain()).not.toContain('Choose a model');
      expect(a.session.model).toBe('small');
    } finally {
      list.held = Promise.resolve();
      await a.send(ESC);
      a.stop();
    }
  });

  it('/rewind leaves the files alone under a running ! command', async () => {
    const a = await app();
    try {
      await edited(a);
      const checkpoints = held();
      const real = a.session.history.checkpoints.bind(a.session.history);
      a.session.history.checkpoints = async () => {
        await checkpoints.until;
        return real();
      };
      await a.type('/rewind');
      await a.type('!sleep 4');
      checkpoints.go();
      await until(() => a.plain().includes('quail started working before /rewind could finish'), 'the refusal');
      expect(a.plain()).not.toContain('Rewind to before');
      expect(a.read('a.txt')).toBe('v2');
    } finally {
      await a.send(ESC);
      a.stop();
    }
  });

  it('/retry holds a message typed while the files go back, and sends it after the retried one', async () => {
    const a = await app();
    try {
      await edited(a);
      const files = held();
      const real = a.session.history.restore.bind(a.session.history);
      a.session.history.restore = async (...args) => {
        await files.until;
        return real(...args);
      };
      const sent = fake.requests.length;
      fake.script = [{ content: 'Did it again.' }, { content: 'And the next.' }, { content: 'Should not be asked.' }];
      await a.type('/retry');
      await until(() => a.plain().includes('Putting the files back'), 'the files to go back');
      await a.type('next');
      await wait(100);
      expect(fake.requests).toHaveLength(sent);
      files.go();
      await until(() => a.plain().includes('And the next.'), 'the message that waited');
      await wait(100);
      expect(fake.requests).toHaveLength(sent + 2);
      expect(userTexts(sent)).toEqual(['first change']);
      expect(userTexts(sent + 1)).toEqual(['first change', 'next']);
      expect(a.read('a.txt')).toBe('v1');
    } finally {
      a.stop();
    }
  });

  it('offers no key to stop /rewind while it puts the files back', async () => {
    const a = await app();
    try {
      await edited(a);
      const files = held();
      const real = a.session.history.restore.bind(a.session.history);
      a.session.history.restore = async (...args) => {
        await files.until;
        return real(...args);
      };
      await a.type('/rewind');
      await until(() => a.plain().includes('Rewind to before'), 'the list');
      await wait(LET_GO_MS); // or it would be the Enter that ran /rewind, still held down
      await a.send('\r');
      await until(() => a.plain().includes('Putting the files back'), 'the files to go back');
      expect(a.plain()).not.toContain('to interrupt');
      await a.type('/clear');
      await until(() => a.plain().includes('/clear has to wait until quail is done'), 'the refusal');
      expect(a.plain()).not.toContain('to interrupt');
      files.go();
      await until(() => a.plain().includes('Rewound to before'), 'the end');
      expect(a.read('a.txt')).toBe('v1');
    } finally {
      a.stop();
    }
  });
});

describe('/undo and /rewind while something else happens, in the terminal (#492)', { timeout: 30_000 }, () => {
  /** quail's edit of a.txt and then of b.txt, which the owner has saved since. */
  async function editedBoth(a: RunningApp) {
    writeFileSync(join(a.session.cwd, 'b.txt'), 'bee\n');
    await edited(a);
    const calls = [
      { name: 'read_file', arguments: { path: 'b.txt' } },
      { name: 'edit_file', arguments: { path: 'b.txt', old_string: 'bee', new_string: 'cee' } },
    ];
    fake.script = [...calls.map((call) => ({ tool_calls: [{ function: call }] })), { content: 'That one too.' }];
    await a.type('second change');
    await until(() => a.plain().includes('That one too.'), 'the second edit');
    await wait(400);
    writeFileSync(join(a.session.cwd, 'b.txt'), 'mine\n');
  }

  it('refuses a second /undo typed ahead of the first one’s question', async () => {
    const a = await app();
    try {
      await editedBoth(a);
      /** The screen with its line breaks taken out: the notices name a long path. */
      const said = () => a.plain().replace(/\s+/g, ' ');
      const reading = held();
      const real = a.session.history.undo.bind(a.session.history);
      a.session.history.undo = async () => {
        await reading.until;
        return real();
      };
      await a.type('/undo');
      await a.type('/undo');
      reading.go();
      await until(() => said().includes('changed after quail'), 'the question');
      await until(() => said().includes('/undo is still asking about'), 'the refusal');
      expect([a.read('a.txt'), a.read('b.txt')]).toEqual(['v2', 'mine']);
      await a.send(ESC);
      await until(() => said().includes('/undo again goes on to the change'), 'the first one to end');
      await a.type('/undo');
      await until(() => said().includes('Reverted last change'), 'the next /undo');
      expect([a.read('a.txt'), a.read('b.txt')]).toEqual(['v1', 'mine']);
    } finally {
      a.stop();
    }
  });

  it('leaves a file alone that is saved as /rewind puts the files back', async () => {
    const a = await app();
    try {
      await edited(a);
      const real = a.session.history.restore.bind(a.session.history);
      a.session.history.restore = async (...args) => {
        writeFileSync(join(a.session.cwd, 'a.txt'), 'saved just now\n');
        return real(...args);
      };
      await a.type('/rewind');
      await until(() => a.plain().includes('Rewind to before'), 'the list');
      await wait(LET_GO_MS); // or it would be the Enter that ran /rewind, still held down
      await a.send('\r');
      await until(() => a.plain().includes('so nothing was rewound'), 'the refusal');
      expect(a.read('a.txt')).toBe('saved just now');
    } finally {
      a.stop();
    }
  });

  it('counts the time and the tokens of what runs now, not those of the turn before', async () => {
    const a = await app();
    try {
      await edited(a);
      fake.script = [{ content: 'A long story. '.repeat(40) }];
      await a.type('tell me');
      await until(() => a.plain().includes('A long story.') && a.plain().includes('Ask quail to build'), 'the answer');
      const files = held();
      const real = a.session.history.restore.bind(a.session.history);
      a.session.history.restore = async (...args) => {
        await files.until;
        return real(...args);
      };
      await a.type('/rewind');
      await until(() => a.plain().includes('Rewind to before'), 'the list');
      await wait(2500);
      await a.send('\r');
      await until(() => a.plain().includes('Putting the files back'), 'the files to go back');
      const line = a
        .plain()
        .split('\n')
        .find((l) => l.includes('Putting the files back'));
      expect(line).toMatch(/Putting the files back… \([01]s\)/);
      files.go();
      await until(() => a.plain().includes('Rewound to before'), 'the end');
    } finally {
      a.stop();
    }
  });
});

describe('/fork in the terminal', { timeout: 30_000 }, () => {
  it('goes on in the copy, whose transcript is on screen, and /resume goes back to the original', async () => {
    const a = await app();
    try {
      fake.script = [
        { content: 'First answer.' },
        { content: 'Second answer.' },
        { content: 'Another second answer.' },
        { content: 'Third answer.' },
      ];
      await a.type('one way');
      await until(() => a.plain().includes('First answer.'), 'the first answer');
      await wait(200);
      await a.type('go on');
      await until(() => a.plain().includes('Second answer.'), 'the second answer');
      await wait(200);
      await a.type('/fork 1');
      await until(() => a.plain().includes('This is a copy of “one way”.'), 'the copy');
      expect(a.plain()).toContain('First answer.');
      expect(a.plain()).not.toContain('Second answer.');
      const copy = a.now();
      expect(copy.id).not.toBe(a.session.id);
      await a.type('another way');
      await until(() => a.plain().includes('Another second answer.'), 'the answer in the copy');
      expect(userTexts(2)).toEqual(['one way', 'another way']);
      await wait(200);
      await a.type(`/resume ${a.session.id}`);
      await until(() => a.plain().includes('Resumed “one way”'), 'the original');
      expect(a.plain()).toContain('Second answer.');
      expect(a.plain()).not.toContain('Another second answer.');
      const words = (id: string) =>
        loadSessionById(id)?.messages.flatMap((m) => (m.role === 'assistant' ? [m.content] : []));
      expect(words(a.session.id)).toEqual(['First answer.', 'Second answer.']);
      expect(words(copy.id)).toEqual(['First answer.', 'Another second answer.']);
    } finally {
      a.stop();
    }
  });
});

describe('memory capture as the terminal goes on in another conversation', { timeout: 30_000 }, () => {
  const FACT = 'Remember that I keep bees.';
  const reads = (r: FakeRequest) => /what a personal assistant should remember/.test(r.messages[0].content);
  /** The app after a turn with something to remember, whose reading waits for `gate` once it has begun. */
  async function told() {
    const gate = held();
    fake.responder = (r) => {
      if (reads(r)) return { content: '{"facts":["Keeps bees."]}', until: gate.until };
      return r.format ? { content: '{}' } : undefined;
    };
    const a = await app({ capture: 'auto', remote: '' });
    fake.script = [{ content: 'Noted.' }];
    await a.type(FACT);
    await until(() => a.plain().includes('Noted.'), 'the answer');
    await wait(200);
    expect(fake.requests.filter(reads)).toHaveLength(0);
    return { a, gate };
  }
  const facts = () => activeRecords().map((r) => r.text);
  afterEach(() => {
    fake.responder = undefined;
    for (const { id } of activeRecords()) deleteMemory(id);
  });

  it.each([
    ['/fork', () => '/fork'],
    ['/resume', (other: string) => `/resume ${other}`],
  ])('%s has the conversation that is left read at once, and /exit waits for that', async (_, line) => {
    const other = randomUUID();
    saveSession({ id: other, mode: 'code', model: 'small', title: 'Another', cwd: '/tmp' }, [typedMessage('hi')]);
    const { a, gate } = await told();
    try {
      await a.type(line(other));
      await until(() => a.now().id !== a.session.id, 'the other conversation');
      await until(() => fake.requests.some(reads), 'the last turn to be read');
      await a.type('/exit');
      await until(() => a.plain().includes('Looking for things worth remembering'), 'quail to say what it waits for');
      await wait(200);
      expect(a.left()).toBe(false);
      gate.go();
      await until(a.left, 'quail to leave');
      expect(facts()).toEqual(['Keeps bees.']);
      expect(capturedUpto(a.session.id)).toBe(2);
    } finally {
      gate.go();
      a.stop();
    }
  });

  it('reads a second copy at once too when it is left for its original, which has the same session id', async () => {
    const { a, gate } = await told();
    try {
      const { id, cwd } = a.session;
      // Too long for one line of the box, so it is not looked for there.
      await a.send(`!${WAITS_FOR_GATE}`);
      await a.send('\r');
      await until(() => existsSync(join(cwd, 'started')), 'the command to run');
      const row = loadSessionById(id);
      if (!row) throw new Error('not saved');
      saveSession(row, [...row.messages, typedMessage('elsewhere')]);
      writeFileSync(join(cwd, 'gate'), '');
      await until(() => a.session.savedId !== id, 'the second copy');
      await a.type(`/resume ${id}`);
      await until(() => a.now() !== a.session, 'the original');
      // Well before the wait after a turn is over, when it would be read anyway if no turn began in the original.
      await until(() => fake.requests.some(reads), 'the copy to be read', 3000);
    } finally {
      gate.go();
      a.stop();
    }
  });

  it('waits for it too when it is left in the middle of a turn, which is stopped first', async () => {
    const { a, gate } = await told();
    const answer = held();
    try {
      await a.type('/fork');
      await until(() => fake.requests.some(reads), 'the last turn to be read');
      const sent = fake.requests.length;
      fake.script = [{ first: 'Working', until: answer.until, content: '.' }];
      await a.type('go on');
      await until(() => fake.requests.length > sent, 'the turn to begin');
      await a.type('/exit');
      await until(() => fake.aborted > 0, 'the turn to stop');
      await wait(200);
      expect(a.left()).toBe(false);
      expect(a.plain()).toContain('Looking for things worth remembering');
      gate.go();
      await until(a.left, 'quail to leave');
      expect(facts()).toEqual(['Keeps bees.']);
    } finally {
      gate.go();
      answer.go();
      a.stop();
    }
  });
});
