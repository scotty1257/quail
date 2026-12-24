import { writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { historyPath } from '../src/paths';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import { FakeOllama, held } from './fake-ollama';
import { fullscreenApp, hasStatusBar, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * The fullscreen terminal app where there is little room: a message taller than the window, a window 40 columns wide
 * or 18 rows tall, and one made narrower while the app runs. The status bar and the keys a panel names stay on screen.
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
  const dir = tempDir('small-terminal');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
});

const UP = '\x1b[A';
const DOWN = '\x1b[B';
const CLEAR = '\x1b[2J\x1b[H';

const app = (columns: number, rows: number) => fullscreenApp(fake, { columns, rows });

describe('a message taller than the window', { timeout: 30_000 }, () => {
  const tall = Array.from({ length: 40 }, (_, i) => `row number ${i + 1}.`).join('\n');

  it.each([
    [80, 24],
    [80, 16],
    [40, 24],
  ])('keeps the cursor and the status bar on a %i×%i screen', async (columns, rows) => {
    writeFileSync(historyPath(), `${JSON.stringify(tall)}\n`);
    const a = await app(columns, rows);
    try {
      await a.press(UP);
      await until(() => a.has('row number 40.'), 'the end of the message');
      expect(a.screen().length).toBeLessThanOrEqual(rows);
      expect(hasStatusBar(a.screen())).toBe(true);
      // The cursor walks up through it: the box follows, and says how much is out of sight.
      for (let i = 0; i < 39; i++) await a.press(UP);
      await until(() => a.has('row number 1.'), 'the start of the message');
      expect(a.has('row number 40.')).toBe(false);
      expect(a.screen().some((l) => /↓ \d+ more/.test(l))).toBe(true);
      expect(hasStatusBar(a.screen())).toBe(true);
      await a.press(DOWN);
      expect(a.has('row number 2.')).toBe(true);
    } finally {
      a.stop();
    }
  });
});

describe("a long answer in the user's own words", { timeout: 30_000 }, () => {
  it.each([
    [80, 24],
    [80, 16],
  ])('scrolls in the question box, with the question and the keys on screen at %i×%i', async (columns, rows) => {
    const ask = { question: 'Which backend?', options: ['SQLite', 'Postgres'] };
    fake.responder = (req) =>
      !req.tools?.some((t) => t.function.name === 'ask_user') || req.messages.some((m) => m.role === 'tool')
        ? { content: 'ok' }
        : { tool_calls: [{ function: { name: 'ask_user', arguments: ask } }] };
    const a = await fullscreenApp(fake, { columns, rows, mode: 'code' });
    try {
      await a.run('go');
      await until(() => a.has('Which backend?'), 'the question');
      await wait(APPROVAL_GRACE_MS + 50);
      await a.press('3');
      await until(() => a.has('Type your answer'), 'the text box');
      await a.press(`${'a long answer '.repeat(150)}the end`);
      await until(() => a.has('the end'), 'the end of the answer');
      for (const text of ['Which backend?', 'Type your answer']) expect(a.has(text), text).toBe(true);
      expect(a.screen().some((l) => /↑ \d+ more/.test(l))).toBe(true);
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      a.stop();
    }
  });
});

describe('a long plan', { timeout: 30_000 }, () => {
  /** The app while quail works on step 9 of a plan of `total` steps. */
  async function planning(total: number, columns: number, rows: number, over: Promise<void>) {
    const steps = Array.from({ length: total }, (_, i) => `do thing ${i + 1}.`);
    fake.responder = (req) => {
      if (!req.tools?.some((t) => t.function.name === 'plan')) return { content: 'A plan' };
      if (req.messages.some((m) => m.role === 'tool')) return { content: 'done', until: over };
      return { tool_calls: [{ function: { name: 'plan', arguments: { steps, start: Math.min(9, total) } } }] };
    };
    const a = await fullscreenApp(fake, { columns, rows, mode: 'code' });
    await a.run('go');
    await until(() => a.screen().some((l) => l.includes('▸ do thing')), 'the plan');
    return a;
  }

  it.each([
    [80, 24],
    [80, 16],
    [40, 24],
  ])('shows the steps around the current one, and how many there are, at %i×%i', async (columns, rows) => {
    const working = held();
    const a = await planning(18, columns, rows, working.until);
    try {
      expect(a.has('step 9 of 18')).toBe(true);
      expect(a.has('▸ do thing 9.')).toBe(true);
      expect(a.has('do thing 1.')).toBe(false);
      expect(a.has('do thing 18.')).toBe(false);
      expect(hasStatusBar(a.screen())).toBe(true);
      // A follow-up as tall as the prompt box gets doesn't push the status bar off either.
      await a.press('a long follow-up '.repeat(80));
      await until(() => a.screen().some((l) => /↑ \d+ more/.test(l)), 'the follow-up');
      expect(a.has('▸ do thing 9.')).toBe(true);
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      working.release();
      a.stop();
    }
  });

  it('shows a plan that fits whole, with no count', async () => {
    const working = held();
    const a = await planning(6, 80, 24, working.until);
    try {
      for (let n = 1; n <= 6; n++) expect(a.has(`do thing ${n}.`), `step ${n}`).toBe(true);
      expect(a.has('step 6 of 6')).toBe(false);
    } finally {
      working.release();
      a.stop();
    }
  });
});

describe('a narrow or short window', { timeout: 30_000 }, () => {
  it.each([
    [40, 24],
    [80, 24],
    [80, 18],
  ])('shows the highlighted setting and the keys at %i×%i', async (columns, rows) => {
    const a = await app(columns, rows);
    try {
      await a.run('/settings');
      await until(() => a.has('Settings'), 'the settings');
      // The empty prompt box under it is one row, its hint cut to fit rather than scrolled.
      expect(a.screen().some((l) => /↓ \d+ more/.test(l))).toBe(false);
      for (let i = 0; i < 25; i++) {
        expect(a.has('❯')).toBe(true);
        expect(a.has('esc close')).toBe(true);
        expect(hasStatusBar(a.screen())).toBe(true);
        await a.press(DOWN);
      }
    } finally {
      a.stop();
    }
  });

  it.each(['/context', '/model'])('shows the keys of %s at 40 columns', async (command) => {
    const a = await app(40, 24);
    try {
      await a.run(command);
      await until(() => a.has('❯'), command);
      // The line of keys may wrap, between any two of its words.
      expect(
        a
          .screen()
          .join(' ')
          .replace(/[┃\s]+/g, ' '),
      ).toContain('esc close');
      expect(hasStatusBar(a.screen())).toBe(true);
    } finally {
      a.stop();
    }
  });

  it('wraps an answer once at 40 columns', async () => {
    fake.script.push({ content: `${'seven77 '.repeat(30)}end.` });
    const a = await app(40, 24);
    try {
      await a.run('hello');
      await until(() => a.has('end.'), 'the answer');
      const rows = a.screen().filter((l) => l.includes('seven77'));
      // Wrapped to a wider line first and to the window after, every second row held one word.
      const words = rows.slice(0, -1).map((l) => l.split('seven77').length - 1);
      expect(words.length).toBeGreaterThan(3);
      expect(words).toEqual(words.map(() => 4));
    } finally {
      a.stop();
    }
  });
});

describe('a window made narrower', { timeout: 30_000 }, () => {
  it('paints the whole screen again once the resize is over, and only then', async () => {
    const a = await app(120, 24);
    const clears = () => a.writes.filter((w) => w.includes(CLEAR)).length;
    try {
      expect(clears()).toBe(0);
      a.resize(100, 24);
      a.resize(90, 24);
      a.resize(80, 24);
      await until(() => clears() > 0, 'a full repaint');
      await wait(200);
      expect(clears()).toBe(1);
      // Text that streams in after it rewrites only its own rows.
      fake.script.push({ content: 'one two three four five six seven.' });
      await a.run('hello');
      await until(() => a.has('six seven.'), 'the answer');
      expect(clears()).toBe(1);
    } finally {
      a.stop();
    }
  });

  it('does the same when only the height changed', async () => {
    const a = await app(80, 40);
    try {
      a.resize(80, 24);
      await until(() => a.writes.some((w) => w.includes(CLEAR)), 'a full repaint');
    } finally {
      a.stop();
    }
  });
});
