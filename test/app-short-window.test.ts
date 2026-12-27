import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KEYS_PAUSE_MS } from '../src/ui/keyinput';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, hasStatusBar, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * The fullscreen terminal app in a window of 12 rows, with each of the things that can stand over the prompt box: the
 * status bar stays in view, and so do the words named here.
 */
const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  answer = held();
  const dir = tempDir('short-window');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

type App = Awaited<ReturnType<typeof fullscreenApp>>;
/** Has the model call `name` once. */
const calling = (name: string, args: Record<string, unknown>) => {
  fake.responder = (req) =>
    !req.tools?.some((t) => t.function.name === name) || req.messages.some((m) => m.role === 'tool')
      ? { content: 'ok' }
      : { tool_calls: [{ function: { name, arguments: args } }] };
};
const long = Array.from({ length: 30 }, (_, i) => `echo "line ${i + 1}."`).join('\n');
/** Holds an answer back until the test is over. */
let answer = held();

/** What is open, how it is opened, and words that stay on screen. */
const STATES: [string, (a: App) => Promise<void>, string[]][] = [
  ['the prompt', async () => {}, ['Ask quail to build']],
  ['a long message', (a) => a.press('many words '.repeat(120)), ['words']],
  [
    'a message about to be cleared',
    (a) => a.press('many words '.repeat(120)).then(() => a.press('\x1b')),
    ['esc again'],
  ],
  ['a shell line', (a) => a.press('!ls'), ['shell mode']],
  [
    'the history search',
    async (a) => {
      await a.run('hello');
      await until(() => a.has('ok'), 'the answer');
      await a.press('\x12');
    },
    ['search history'],
  ],
  [
    'a command to approve',
    async (a) => {
      calling('run_command', { command: `${long}\nrm -rf ../somewhere-else` });
      await a.run('go');
      await until(() => a.has('Do you want to proceed?'), 'the approval');
    },
    ['Needs your OK', '❯ 1. Yes', '3. No'],
  ],
  [
    'a command to approve with five answers',
    async (a) => {
      calling('run_command', { command: `node -e '${long}'` });
      await a.run('go');
      await until(() => a.has('Do you want to proceed?'), 'the approval');
    },
    ['❯ 1. Yes', 'No, tell quail'],
  ],
  [
    'a command to edit',
    async (a) => {
      calling('run_command', { command: `${long}\nrm -rf ../somewhere-else` });
      await a.run('go');
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('e');
      await until(() => a.has('Edit the command'), 'the editor');
    },
    ['Needs your OK'],
  ],
  [
    'a question',
    async (a) => {
      calling('ask_user', { question: 'Which backend?', options: ['SQLite', 'Postgres', 'Files', 'None'] });
      await a.run('go');
      await until(() => a.has('Which backend?'), 'the question');
    },
    ['❯ 1. SQLite', '5. ', 'to pick'],
  ],
  [
    'a question with six options',
    async (a) => {
      calling('ask_user', { question: 'Which one?', options: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'] });
      await a.run('go');
      await until(() => a.has('Which one?'), 'the question');
    },
    ['Which one?', '❯ 1. One', '6. Six', '7. '],
  ],
  [
    'an answer of your own',
    async (a) => {
      calling('ask_user', { question: 'Which backend?', options: ['SQLite', 'Postgres', 'Files', 'None'] });
      await a.run('go');
      await until(() => a.has('Which backend?'), 'the question');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('5');
      await until(() => a.has('Type your answer'), 'the text box');
    },
    ['your answer'],
  ],
  [
    'a plan with two messages that wait',
    async (a) => {
      const steps = Array.from({ length: 12 }, (_, i) => `do thing ${i + 1}.`);
      fake.responder = (req) => {
        if (!req.tools?.some((t) => t.function.name === 'plan')) return { content: 'ok' };
        if (req.messages.some((m) => m.role === 'tool')) return { content: 'done', until: answer.until };
        return { tool_calls: [{ function: { name: 'plan', arguments: { steps, start: 5 } } }] };
      };
      await a.run('go');
      await until(() => a.has('Type to queue'), 'the turn');
      await a.run('one more');
      await a.run('and another');
    },
    ['⧗ ', 'queued'],
  ],
  ['/settings', (a) => a.run('/settings').then(() => until(() => a.has('esc close'), 'the settings')), ['❯']],
  [
    '/context',
    (a) => a.run('/context').then(() => until(() => a.has('Context'), 'the panel')),
    ['❯ █ System prompt', '↑↓ select', 's summarize now'],
  ],
  [
    "the parts of /context's messages",
    async (a) => {
      await a.run('hello');
      await until(() => a.has('ok'), 'the answer');
      await a.run('/context');
      await until(() => a.has('❯ █ System prompt'), 'the panel');
      await a.press('\r');
      await until(() => a.has('Context: System prompt'), 'the parts');
    },
    ['esc back'],
  ],
  [
    '/context over a turn, with messages that wait',
    async (a) => {
      fake.responder = () => ({ content: 'done', until: answer.until });
      await a.run('go');
      await until(() => a.has('Type to queue'), 'the turn');
      await a.run('one more');
      await a.run('/context');
      await until(() => a.has('System prompt'), 'the panel');
    },
    ['❯ █ System prompt', '↑↓ select'],
  ],
  [
    'why /context does not summarize now',
    async (a) => {
      fake.responder = () => ({ content: 'done', until: answer.until });
      await a.run('go');
      await until(() => a.has('Type to queue'), 'the turn');
      await a.run('/context');
      await until(() => a.has('System prompt'), 'the panel');
      await wait(KEYS_PAUSE_MS + 50);
      await a.press('s');
      await until(() => a.has('quail is working.'), 'why not');
    },
    ['❯ █ System prompt', 'quail is working.'],
  ],
  ['/model', (a) => a.run('/model').then(() => until(() => a.has('❯'), 'the models')), ['esc close']],
  [
    '/connect',
    (a) => a.run('/connect openrouter').then(() => until(() => a.has('Connect openrouter'), 'the box')),
    ['paste your API key'],
  ],
  [
    '/connect, after ctrl+g',
    async (a) => {
      await a.run('/connect openrouter');
      await until(() => a.has('Connect openrouter'), 'the box');
      await a.press('\x07');
    },
    ['no editor here'],
  ],
];

describe.each([
  [80, 12],
  [40, 12],
])('a window of %i×%i', { timeout: 30_000 }, (columns, rows) => {
  it.each(STATES)('keeps the status bar under %s', async (_what, open, words) => {
    const a = await fullscreenApp(fake, { columns, rows, mode: 'code' });
    try {
      await open(a);
      await wait(100);
      expect(a.screen().length).toBeLessThanOrEqual(rows);
      expect(hasStatusBar(a.screen())).toBe(true);
      for (const text of words) expect(a.has(text), text).toBe(true);
    } finally {
      answer.release();
      a.stop();
    }
  });
});

it('shows a question of two lines whole over six options in a window of 80×12', { timeout: 30_000 }, async () => {
  const question = `Which way should this go? ${'The parser is used in many places. '.repeat(3)}Think of that.`;
  calling('ask_user', { question, options: ['One', 'Two', 'Three', 'Four', 'Five', 'Six'] });
  const a = await fullscreenApp(fake, { columns: 80, rows: 12, mode: 'code' });
  try {
    await a.run('go');
    await until(() => a.has('Which way'), 'the question');
    await wait(100);
    for (const text of ['Think of that.', '❯ 1. One', '6. Six', '7. ']) expect(a.has(text), text).toBe(true);
    expect(hasStatusBar(a.screen())).toBe(true);
  } finally {
    a.stop();
  }
});
