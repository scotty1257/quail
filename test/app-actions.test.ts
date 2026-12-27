import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LET_GO_MS } from '../src/interaction/heldkey';
import type * as ModelList from '../src/interaction/modellist';
import { commandsDir } from '../src/paths';
import * as store from '../src/store/db';
import { loadHistory } from '../src/ui/history';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import type * as Dictate from '../src/voice/dictate';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { realTempDir, tempDir } from './helpers';
import { WAITS_FOR_GATE } from './shell-gate';

/*
 * The action search (ctrl+p) in the running terminal app: what it opens over, that a pick leaves the draft and the ↑
 * history alone, and that no key pressed in it answers anything else.
 */

/** What /model's list waits for: nothing, unless a test holds it back as a slow catalogue would. */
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

/** A microphone that hears nothing until it is told to stop. */
const microphone = vi.hoisted(() => ({ cancelled: 0 }));
vi.mock('../src/voice/dictate', async (original) => ({
  ...(await original<typeof Dictate>()),
  resolveVoice: () => ({ ok: true, plan: { maxSeconds: 60 } }),
  startRecording: () => ({
    exited: new Promise(() => {}),
    stop: () => new Promise(() => {}),
    cancel: () => void microphone.cancelled++,
  }),
}));

const fake = new FakeOllama();
let configFile = '';
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  store.closeDb();
  list.held = Promise.resolve();
  const dir = tempDir('app-actions');
  configFile = join(dir, 'config.toml');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', join(dir, 't.db'));
});

const [CTRL_C, CTRL_P, CTRL_R, CTRL_T] = ['\x03', '\x10', '\x12', '\x14'];
const [ENTER, ESC, UP] = ['\r', '\x1b', '\x1b[A'];
const SETTINGS_KEYS = 'enter/space change';
const TITLE = 'Find an action';
const RENAME_BOX = 'Rename the conversation · enter runs it · esc cancels';

type Running = Awaited<ReturnType<typeof fullscreenApp>>;
const open = (o: Partial<Parameters<typeof fullscreenApp>[1]> = {}) =>
  fullscreenApp(fake, { columns: 120, rows: 40, ...o });

/** Opens the list and types `words` in it, long enough before the next key that Enter picks. */
async function search(a: Running, words = '') {
  await a.press(CTRL_P);
  await until(() => a.has(TITLE), 'the list');
  if (words) {
    await a.press(words);
    await until(() => a.has(`filter: ${words}`), `the search for ${words}`);
  }
  await wait(APPROVAL_GRACE_MS + 20);
}

/** Has the model call run_command once `go` is let go, and then answer. */
function commandAfter(go: Promise<unknown>, command: string) {
  fake.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    if (req.messages.some((m) => m.role === 'tool')) return { content: 'All done.' };
    return {
      first: 'On it.',
      content: ' Now.',
      tool_calls: [{ function: { name: 'run_command', arguments: { command } } }],
      until: go,
    };
  };
}

describe('the action search in the terminal app', { timeout: 30_000 }, () => {
  it('runs what is picked, and leaves the draft and the ↑ history as they were', async () => {
    const a = await open();
    try {
      await a.press('half a thought');
      await search(a, 'open todos');
      expect(a.has('❯ Show open todos /todos · show open todos')).toBe(true);
      await a.press(ENTER);
      await until(() => !a.has(TITLE) && a.has('No open todos'), 'what /todos says');
      expect(a.has('› half a thought')).toBe(true);
      expect(loadHistory()).toEqual([]);
      // The prompt has the keys again.
      await a.press(' more');
      await until(() => a.has('› half a thought more'), 'the draft, typed on');
      expect(fake.requests).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it('shows eight actions or more in a window of 80 by 24, and says when nothing matches', async () => {
    const a = await open({ columns: 80, rows: 24 });
    try {
      await search(a);
      expect(a.screen().filter((line) => /^\s*┃ [ ❯] \S.* \/\w+ ·/.test(line)).length).toBeGreaterThanOrEqual(8);
      expect(a.has('esc cancel')).toBe(true);
      await a.press('zebra');
      await until(() => a.has('nothing matches'), 'the sentence');
      await a.press(ENTER);
      expect(a.has(TITLE)).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('searches for a digit too, and picks no row by its number', async () => {
    const a = await open();
    try {
      await search(a);
      expect(a.screen().some((line) => /\d\. /.test(line))).toBe(false);
      await a.press('3');
      await until(() => a.has('filter: 3'), 'the search for 3');
      await a.press('d');
      await until(() => a.has('filter: 3d') && a.has('❯ Open a 3D part'), 'the 3D part');
      expect(a.session.mode).toBe('chat');
    } finally {
      a.stop();
    }
  });

  it('takes a picked command back on esc while it is being written, and leaves the draft alone', async () => {
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'standup.md'), 'Sum up: !`until [ -e go ]; do sleep 0.05; done; echo done`');
    const a = await open();
    try {
      await a.press('half a thought');
      await search(a, 'standup');
      await a.press(ENTER);
      await until(() => a.has('preparing the command'), 'the command to wait');
      expect(a.has('esc to cancel')).toBe(true);
      await a.press(ESC);
      await until(() => !a.has('preparing the command'), 'the command to go');
      expect(a.has('/standup')).toBe(false);
      expect(a.has('› half a thought')).toBe(true);
      expect(fake.requests).toEqual([]);
    } finally {
      writeFileSync(join(a.cwd, 'go'), '');
      a.stop();
    }
  });

  it('keeps what is typed right behind ctrl+p, and its Enter, out of the prompt', async () => {
    const a = await open();
    try {
      await a.press('half a thought');
      for (const typed of [`model${ENTER}`, '\x1b[200~pasted\x1b[201~']) {
        await a.press(`${CTRL_P}${typed}`);
        await until(() => a.has(TITLE), 'the list');
        await wait(LET_GO_MS);
        await a.press(ESC);
        await until(() => !a.has(TITLE), 'the list to close');
        await wait(LET_GO_MS);
      }
      expect(a.has('› half a thought')).toBe(true);
      expect(a.has('half a thoughtmodel') || a.has('pasted')).toBe(false);
      expect(fake.requests).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it('moves up with ctrl+p once it is open, but not with the one that opened it, held down', async () => {
    const a = await open();
    try {
      await search(a);
      await a.press(CTRL_P);
      expect(a.screen().find((line) => line.includes('❯'))).toContain('❯ Show commands and shortcuts');
      await wait(LET_GO_MS);
      await a.press(CTRL_P);
      await until(() => a.has('❯ Redraw the screen'), 'the last action');
    } finally {
      a.stop();
    }
  });

  it('opens the list a command asks with whole, not narrowed by the search that found the command', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = await open();
    try {
      await a.run('hi there');
      await until(() => a.has('Hello.') && a.has('Message quail'), 'the answer');
      await search(a, 'delete a message');
      await a.press(ENTER);
      await until(() => a.has('Delete') && !a.has(TITLE), "/delete's list");
      expect(a.has('filter:')).toBe(false);
      expect(a.has('nothing matches')).toBe(false);
      // The Enter that picked /delete, held, picks nothing here.
      await wait(APPROVAL_GRACE_MS + 20);
      await a.press(ENTER);
      expect(a.session.conversation.view.messages.length).toBeGreaterThan(0);
    } finally {
      a.stop();
    }
  });

  it('folds and unfolds, and redraws, which have no command', async () => {
    const thinking = Array.from({ length: 12 }, (_, i) => `const row${i} = ${i};`).join('\n');
    fake.script = [{ content: `\`\`\`js\n${thinking}\n${'// more\n'.repeat(60)}const last = 1;\n\`\`\`` }];
    const a = await open({ rows: 90 });
    try {
      await a.run('some code');
      await until(() => a.has('row0') && a.has('ctrl+o'), 'the folded code');
      await search(a, 'fold');
      await a.press(ENTER);
      await until(() => a.has('const last = 1;') && !a.has('ctrl+o to expand'), 'the whole code');
      await search(a, 'redraw');
      await a.press(ENTER);
      await until(() => !a.has(TITLE) && a.has('Message quail'), 'the prompt again');
    } finally {
      a.stop();
    }
  });

  it('does not open over history search, an /edit or the words it asks for', async () => {
    fake.script = [{ content: 'Hello.' }];
    const a = await open();
    try {
      await a.run('hi there');
      await until(() => a.has('Hello.') && a.has('Message quail'), 'the answer');
      await a.press(CTRL_R);
      await until(() => a.has('search history'), 'the history search');
      await a.press(CTRL_P);
      expect(a.has(TITLE)).toBe(false);
      await a.press(ESC);
      await until(() => !a.has('search history'), 'the search to close');
      await a.run('/edit');
      await until(() => a.has('Editing message 1'), 'the edit');
      await a.press(CTRL_P);
      expect(a.has(TITLE)).toBe(false);
      await a.press(ESC);
      await until(() => a.has('Left message 1'), 'the edit to close');
      await search(a, 'rename');
      await a.press(ENTER);
      await until(() => a.has(RENAME_BOX), 'the box');
      await a.press(CTRL_P);
      expect(a.has(TITLE)).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('leaves a recording going: ctrl+p is not for the list while the prompt listens', async () => {
    const a = await open();
    try {
      await a.press(CTRL_T);
      await until(() => a.has('● Recording'), 'the recording');
      await a.press(CTRL_P);
      expect(a.has(TITLE)).toBe(false);
      expect(microphone.cancelled).toBe(0);
      expect(a.has('● Recording')).toBe(true);
      await a.press(ESC);
      await until(() => microphone.cancelled === 1, 'the recording to be given up');
    } finally {
      a.stop();
    }
  });

  it('gives way to a list that comes late, so one key never moves both', async () => {
    const slow = held();
    list.held = slow.until as Promise<void>;
    const a = await open();
    try {
      await a.run('/model');
      await search(a);
      slow.release();
      await until(() => a.has('Choose a model'), 'the models');
      expect(a.has(TITLE)).toBe(false);
      await a.press(ESC);
      await until(() => !a.has('Choose a model'), 'the models to close');
      expect(a.has(TITLE)).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('changes no setting with the Enter that opened the settings, held down', async () => {
    const a = await open();
    try {
      await search(a, 'open settings');
      await a.press(ENTER);
      await until(() => a.has(SETTINGS_KEYS), 'the settings');
      for (let i = 0; i < 5; i++) await a.press(ENTER);
      expect(existsSync(configFile) ? readFileSync(configFile, 'utf8') : '').toBe('');
      expect(a.has('enter save')).toBe(false);
    } finally {
      a.stop();
    }
  });
});

describe('the action search while a turn runs', { timeout: 30_000 }, () => {
  it('stands aside for an approval, so one Enter answers that alone, and comes back after it', async () => {
    const go = held();
    commandAfter(go.until, 'touch made.txt');
    const a = await open({ mode: 'code' });
    try {
      await a.run('make it');
      await until(() => a.has('On it.'), 'the turn');
      await search(a, 'rename');
      go.release();
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      expect(a.has(TITLE)).toBe(false);
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press(ENTER);
      await until(() => existsSync(join(a.cwd, 'made.txt')) && a.has('All done.'), 'the command to run');
      expect(a.has(RENAME_BOX)).toBe(false);
      await until(() => a.has(TITLE), 'the list again');
      await a.press(ESC);
      await until(() => !a.has(TITLE), 'the list to close');
    } finally {
      a.stop();
    }
  });

  it('has the settings it opened stand aside for an approval too', async () => {
    const go = held();
    commandAfter(go.until, 'touch made.txt');
    const a = await open({ mode: 'code', rows: 50 });
    try {
      await a.run('make it');
      await until(() => a.has('On it.'), 'the turn');
      await search(a, 'open settings');
      await a.press(ENTER);
      await until(() => a.has(SETTINGS_KEYS), 'the settings');
      go.release();
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      expect(a.has(SETTINGS_KEYS)).toBe(false);
      await wait(LET_GO_MS);
      await a.press(ENTER);
      await until(
        () => existsSync(join(a.cwd, 'made.txt')) && a.has(SETTINGS_KEYS),
        'the command, and the settings again',
      );
      await until(() => a.has('Ask quail to build'), 'the turn to end');
      expect(a.has('enter save')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('does not open while an approval waits, and leaves it unanswered', async () => {
    commandAfter(Promise.resolve(), 'touch made.txt');
    const a = await open({ mode: 'code' });
    try {
      await a.run('make it');
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press(CTRL_P);
      expect(a.has(TITLE)).toBe(false);
      expect(a.has('Do you want to proceed?')).toBe(true);
      expect(existsSync(join(a.cwd, 'made.txt'))).toBe(false);
    } finally {
      await a.press(CTRL_C);
      a.stop();
    }
  });

  it('acts on what is on screen when the action is picked, not when the list opened', async () => {
    const go = held();
    const end = held();
    fake.responder = (req) => {
      if (!req.tools?.length) return { content: 'Title' };
      if (req.messages.some((m) => m.role === 'tool')) return { first: 'Listed', content: ' it.', until: end.until };
      return {
        first: 'On it.',
        content: ' Now.',
        tool_calls: [{ function: { name: 'list_dir', arguments: { path: '.' } } }],
        until: go.until,
      };
    };
    const a = await open({ mode: 'code' });
    writeFileSync(join(a.cwd, 'only-here.txt'), '');
    try {
      await a.run('look');
      await until(() => a.has('On it.'), 'the turn');
      await search(a, 'last tool');
      go.release();
      await until(() => a.has('Listed'), 'the tool to have run');
      await a.press(ENTER);
      await until(() => !a.has(TITLE), 'the pick');
      await until(() => a.has('only-here.txt'), "the tool's output");
      expect(a.has('No tool output yet')).toBe(false);
    } finally {
      end.release();
      a.stop();
    }
  });
});

describe('a conversation found by its title', { timeout: 30_000 }, () => {
  const save = (id: string, title: string | null, said = `about ${id}`) =>
    store.saveSession({ id, mode: 'code', model: 'small', title, cwd: '/work/site' }, [
      { role: 'user', content: said },
      { role: 'assistant', content: `Answer to ${id}.` },
    ]);

  it('is resumed as /resume resumes it, with the draft left in the box', async () => {
    save('trip', 'Ferries to Lisbon');
    save('said', 'Lunch', 'lisbon');
    for (const id of ['trip', 'said']) store.markUnseen(store.loadSessionById(id)?.uid ?? '');
    const a = await open();
    try {
      await a.press('half a thought');
      await search(a, 'lisbon ferr');
      expect(a.has('Conversations')).toBe(true);
      expect(a.has('❯ Ferries to Lisbon code · just now · /work/site')).toBe(true);
      expect(a.has('Lunch')).toBe(false);
      await a.press(ENTER);
      await until(() => a.has('Resumed “Ferries to Lisbon”'), 'the conversation');
      expect(a.has('Answer to trip.')).toBe(true);
      // Its reply is on screen here, so no list says it is new any more.
      expect(store.unseenSessions().map((s) => s.id)).toEqual(['said']);
      expect(a.has('› half a thought')).toBe(true);
      expect(loadHistory()).toEqual([]);
      expect(fake.requests).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it('comes before the actions, but not before the one that was named', async () => {
    save('todos', 'Todos for the garden');
    const a = await open();
    try {
      await search(a, 'todo');
      expect(a.has('❯ Todos for the garden')).toBe(true);
      expect(a.has('Show open todos')).toBe(true);
      await a.press('s');
      await until(() => a.has('filter: todos'), 'the whole name');
      expect(a.has('❯ Show open todos')).toBe(true);
      await wait(APPROVAL_GRACE_MS + 20);
      await a.press(ENTER);
      await until(() => a.has('No open todos'), 'what /todos says');
    } finally {
      a.stop();
    }
  });

  it('just closes the list when it is the one on screen', async () => {
    const a = await open();
    try {
      save(a.session.id, 'The one here');
      await search(a, 'one here');
      expect(a.has('❯ The one here')).toBe(true);
      await a.press(ENTER);
      await until(() => !a.has(TITLE), 'the list to close');
      await wait(100);
      expect(a.has('Resumed') || a.has('Answer to')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('is the original again when this window went on in a second copy of it, which is the one on screen', async () => {
    const a = await open();
    const project = realTempDir('app-actions-project');
    try {
      a.session.cwd = project;
      await a.press('!echo printed\r');
      await until(() => store.loadSessionById(a.session.id) !== undefined, 'the conversation to be saved');
      // Another window writes in it while something runs here.
      await a.press(`!${WAITS_FOR_GATE}\r`);
      await until(() => existsSync(join(project, 'started')), 'the command to run');
      const row = store.loadSessionById(a.session.id);
      if (!row) throw new Error('not saved');
      const elsewhere = { role: 'assistant', content: 'Elsewhere.' };
      store.saveSession({ ...row, title: 'Two windows' }, [...row.messages, elsewhere]);
      writeFileSync(join(project, 'gate'), '');
      await until(() => a.has('also went on in another window'), 'the second copy');
      const copy = a.session.savedId ?? '';
      expect(copy).not.toBe(a.session.id);
      store.renameSession(copy, 'My copy');

      await search(a, 'my copy');
      await a.press(ENTER);
      await until(() => !a.has(TITLE), 'the list to close');
      await wait(100);
      expect(a.has('Resumed')).toBe(false);

      await search(a, 'two windows');
      expect(a.has('❯ Two windows')).toBe(true);
      await a.press(ENTER);
      await until(() => a.has('Resumed “Two windows”'), 'the original');
      expect(a.has('Elsewhere.')).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('is said to be gone when it was deleted since, and nothing changes', async () => {
    save('gone', 'Soon deleted');
    const a = await open();
    try {
      await search(a, 'soon');
      store.deleteSessionsById(['gone']);
      expect(a.has('❯ Soon deleted')).toBe(true);
      await a.press(ENTER);
      await until(() => a.has('Session not found'), 'the refusal');
      expect(a.has('Resumed')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('waits for the turn that runs, as /resume does', async () => {
    save('trip', 'Ferries to Lisbon');
    const go = held();
    fake.responder = (req) =>
      req.tools?.length ? { first: 'On it.', content: ' Now.', until: go.until } : { content: 'Title' };
    const a = await open();
    try {
      await a.run('look');
      await until(() => a.has('On it.'), 'the turn');
      await search(a, 'ferries');
      await a.press(ENTER);
      await until(() => a.has('/resume has to wait until quail is done'), 'the refusal');
      expect(a.has('Resumed')).toBe(false);
      expect(a.has('On it.')).toBe(true);
    } finally {
      go.release();
      a.stop();
    }
  });

  it('shows a title over several lines, or with markup or a control sequence in it, as one plain line', async () => {
    save('odd', 'Odd **title**\n<b>here</b> \x1b[31mred\x1b[0m \u202egpj');
    save('none', null);
    const a = await open();
    try {
      await search(a, 'odd');
      expect(a.has('❯ Odd **title** <b>here</b> red gpj code · just now')).toBe(true);
      expect(a.has('untitled')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('fits a window of 44 by 16, one line to a row, with the keys under them', async () => {
    for (let i = 0; i < 8; i++) save(`trip-${i}`, `A trip number ${i} with a title far too long for one line of it`);
    const a = await open({ columns: 44, rows: 16 });
    try {
      await search(a, 'trip');
      const lines = a.screen();
      expect(lines.length).toBeLessThanOrEqual(16);
      expect(lines.every((l) => l.length <= 44)).toBe(true);
      expect(a.has('Conversations')).toBe(true);
      expect(lines.filter((l) => /A trip number/.test(l)).length).toBeGreaterThanOrEqual(3);
      expect(a.has('enter confirm')).toBe(true);
      await a.press(ENTER);
      await until(() => a.has('Resumed'), 'the conversation');
    } finally {
      a.stop();
    }
  });
});

describe('an action that needs words', { timeout: 30_000 }, () => {
  /** The box that asks for a new title, with `draft` in the prompt behind it. */
  async function renaming(draft = 'half a thought') {
    const a = await open();
    await a.press(draft);
    await search(a, 'rename');
    await a.press(ENTER);
    await until(() => a.has(RENAME_BOX), 'the box');
    expect(a.has('New title')).toBe(true);
    expect(a.has(draft)).toBe(false);
    return a;
  }

  it('asks for them in the prompt box, runs with them, and gives the draft back', async () => {
    const a = await renaming();
    try {
      await a.press('/etc and other tales');
      await a.press(ENTER);
      await until(() => a.has('Renamed to “/etc and other tales”'), 'the new title');
      expect(a.has('› half a thought')).toBe(true);
      expect(a.has(RENAME_BOX)).toBe(false);
      expect(loadHistory()).toEqual([]);
      expect(fake.requests).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it.each([
    ['esc', ESC],
    ['ctrl+c', CTRL_C],
    ['Enter with nothing typed', ENTER],
  ])('runs nothing on %s, and gives the draft back', async (_name, key) => {
    const a = await renaming();
    try {
      // The Enter that picked the action, held, does not close the box.
      await a.press(ENTER);
      expect(a.has(RENAME_BOX)).toBe(true);
      await wait(LET_GO_MS);
      await a.press(key);
      await until(() => !a.has(RENAME_BOX), 'the box to close');
      expect(a.has('› half a thought')).toBe(true);
      expect(a.has('This session is')).toBe(false);
      expect(a.has('again to')).toBe(false);
      expect(a.session.title).toBeNull();
      expect(fake.requests).toEqual([]);
    } finally {
      a.stop();
    }
  });

  it("asks for an own command's words too, and sends it with them", async () => {
    mkdirSync(commandsDir(), { recursive: true });
    writeFileSync(join(commandsDir(), 'praise.md'), 'Write a poem about $ARGUMENTS please');
    fake.script = [{ content: 'O quail.' }];
    const a = await open();
    try {
      await search(a, 'praise');
      await a.press(ENTER);
      await until(() => a.has('/praise · enter runs it') && a.has('The words to put after /praise'), 'the box');
      await a.press('small birds');
      await a.press(ENTER);
      await until(() => a.has('O quail.'), 'the answer');
      expect(fake.requests[0].messages.at(-1)?.content).toContain('Write a poem about small birds please');
      await a.press(UP);
      expect(a.has('› /praise')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('keeps its words while an approval is answered, which esc there does not give up', async () => {
    const go = held();
    commandAfter(go.until, 'touch made.txt');
    const a = await open({ mode: 'code' });
    try {
      await a.run('make it');
      await until(() => a.has('On it.'), 'the turn');
      await search(a, 'rename');
      await a.press(ENTER);
      await until(() => a.has(RENAME_BOX), 'the box');
      await a.press('Making things');
      go.release();
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press(ESC);
      await until(() => !a.has('Do you want to proceed?'), 'the approval to be answered');
      expect(a.has(RENAME_BOX)).toBe(true);
      await wait(LET_GO_MS);
      await a.press(ENTER);
      await until(() => a.has('Renamed to “Making things”'), 'the new title');
      expect(existsSync(join(a.cwd, 'made.txt'))).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('leaves a queued message to the prompt: ↑ in the box takes none back', async () => {
    const end = held();
    fake.responder = (req) =>
      req.messages.at(-1)?.content.includes('first')
        ? { first: 'Going', content: ' on.', until: end.until }
        : { content: 'ok' };
    const a = await open();
    try {
      await a.run('first');
      await until(() => a.has('Going'), 'the turn');
      await a.press('second');
      await a.press(ENTER);
      await until(() => a.has('second') && !a.has('› second'), 'the queued message');
      await search(a, 'rename');
      await a.press(ENTER);
      await until(() => a.has(RENAME_BOX), 'the box');
      await a.press(UP);
      await wait(100);
      await a.press(ESC);
      await until(() => !a.has(RENAME_BOX), 'the box to close');
      end.release();
      await until(
        () => fake.requests.some((r) => r.messages.at(-1)?.content.includes('second')),
        'the queued message to go',
      );
    } finally {
      end.release();
      a.stop();
    }
  });
});
