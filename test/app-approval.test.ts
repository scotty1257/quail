import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, hasStatusBar, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * The approval of a command in the running terminal app: whatever the command's length, the question, the reason and
 * the answers are on screen with it, and PgUp and PgDn reach all of it (#447).
 */
const fake = new FakeOllama();
beforeAll(async () => {
  await fake.start();
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  const dir = tempDir('app-approval');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

const ESC = '\x1b';
const PG_UP = '\x1b[5~';
const PG_DOWN = '\x1b[6~';

/** The app in code mode, its model about to ask to run `command` once `when` is over. */
async function fullscreenAppAsking(
  command: string,
  columns: number,
  rows: number,
  { when, background }: { when?: Promise<void>; background?: boolean } = {},
) {
  fake.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    if (req.messages.some((m) => m.role === 'tool')) return { content: 'All done.' };
    const args = { command, ...(background ? { background } : {}) };
    return { content: '', tool_calls: [{ function: { name: 'run_command', arguments: args } }], until: when };
  };
  const a = await fullscreenApp(fake, { columns, rows, mode: 'code' });
  await a.run('go');
  return a;
}

/** The app at the moment the approval of `command` is on screen. */
async function asking(command: string, columns: number, rows: number) {
  const a = await fullscreenAppAsking(command, columns, rows);
  await until(() => a.has('$ '), 'the approval');
  return a;
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `echo "line ${i + 1}."`);
/** A command with a line that deletes, so the box has a reason and offers no lasting grant. */
const deleting = (n: number) => [...lines(n), 'rm -rf ../somewhere-else'].join('\n');

describe('approving a long command in the terminal app', { timeout: 30_000 }, () => {
  it.each([
    [80, 24],
    [80, 16],
    [40, 24],
  ])('keeps the question, the reason and the answers at %i×%i, and scrolls to all of it', async (columns, rows) => {
    const a = await asking(deleting(60), columns, rows);
    try {
      const onScreen = () => {
        expect(a.screen().length).toBeLessThanOrEqual(rows);
        for (const text of ['Run command', 'Needs your OK', 'Do you want to proceed?', '❯ 1. Yes', '3. No, tell quail'])
          expect(a.has(text), text).toBe(true);
        expect(hasStatusBar(a.screen())).toBe(true);
      };
      onScreen();
      expect(a.screen().some((l) => /lines 1–\d+ of 61 · PgUp\/PgDn/.test(l))).toBe(true);
      const seen = new Set<string>();
      const look = () => {
        for (const row of a.screen()) for (const m of row.matchAll(/line \d+\.|somewhere-else/g)) seen.add(m[0]);
      };
      look();
      for (let i = 0; i < 60 && !a.has('somewhere-else'); i++) {
        await a.press(PG_DOWN);
        look();
        onScreen();
      }
      expect(seen.size).toBe(61);
      expect(a.screen().some((l) => /–61 of 61/.test(l))).toBe(true);
      await a.press(PG_UP);
      expect(a.has('somewhere-else')).toBe(false);
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press(ESC);
      await until(() => !a.has('Do you want to proceed?'), 'the box to close');
    } finally {
      a.stop();
    }
  });

  it.each([
    [80, 24],
    [80, 16],
  ])('keeps all five answers at %i×%i when there is no reason', async (columns, rows) => {
    const a = await asking(`node -e '${lines(50).join('\n')}'`, columns, rows);
    try {
      for (const text of ['Do you want to proceed?', '❯ 1. Yes', 'Edit the command first', 'No, tell quail'])
        expect(a.has(text), text).toBe(true);
      expect(a.has('of 50 · PgUp/PgDn to scroll')).toBe(true);
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('says that a background command keeps running, also over the box it is edited in', async () => {
    const a = await fullscreenAppAsking(deleting(60), 80, 16, { background: true });
    try {
      await until(() => a.has('Run it and keep it running in the background?'), 'the question');
      expect(hasStatusBar(a.screen())).toBe(true);
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('e');
      await until(() => a.has('then enter to run it in the background'), 'the editor');
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('gives the prompt box and what was typed in it back after the answer on a short screen', async () => {
    const typed = held();
    const a = await fullscreenAppAsking(deleting(60), 80, 16, { when: typed.until });
    try {
      await until(() => a.has('Type to queue'), 'the turn');
      await a.press('my draft');
      await until(() => a.has('› my draft'), 'the draft');
      typed.release();
      await until(() => a.has('Do you want to proceed?'), 'the approval');
      expect(a.has('my draft')).toBe(false);
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press(ESC);
      await until(() => a.has('› my draft'), 'the prompt again');
    } finally {
      a.stop();
    }
  });

  it('draws a short command as it always has', async () => {
    const a = await asking('rm -rf ../somewhere-else', 80, 24);
    try {
      const box = a.screen();
      const from = box.findIndex((l) => l.includes('Run command'));
      expect(box.slice(from - 1, from + 11).map((l) => l.replace(/^ ┃ ?/, ''))).toEqual([
        '',
        'Run command',
        '',
        ' $ rm -rf ../somewhere-else',
        '',
        expect.stringMatching(/^▲ Needs your OK: /),
        '',
        'Do you want to proceed?',
        '❯ 1. Yes',
        '  2. Edit the command first',
        '  3. No, tell quail what to do instead',
        '',
      ]);
      expect(a.has('PgUp')).toBe(false);
    } finally {
      a.stop();
    }
  });

  it('scrolls the command in the box that edits it, with its keys on screen', async () => {
    const a = await asking(deleting(60), 80, 16);
    try {
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('e');
      await until(() => a.has('Edit the command'), 'the edit box');
      expect(a.has('somewhere-else')).toBe(true);
      expect(a.screen().some((l) => /↑ \d+ more/.test(l))).toBe(true);
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      a.stop();
    }
  });
});
