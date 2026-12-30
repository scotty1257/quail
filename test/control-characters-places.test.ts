import { stripVTControlCharacters } from 'node:util';
import { renderToString } from 'ink';
import { createElement, type ReactElement } from 'react';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Session } from '../src/agent/session';
import { note, print, say } from '../src/cli/print';
import { profileCommand } from '../src/cli/profilerun';
import { DEFAULTS } from '../src/config';
import { setLinks } from '../src/links';
import { saveProfile } from '../src/models/profile';
import { Shutdown } from '../src/shutdown';
import { Banner, MemoryReview, Select, ToolLine } from '../src/ui/components';
import { renderConflicts } from '../src/ui/conflict';
import { ConflictDialog } from '../src/ui/conflictdialog';
import { renderDiff } from '../src/ui/diffview';
import { branchLabel, Header } from '../src/ui/header';
import { barState } from '../src/ui/statusbar';
import { TurnStatus } from '../src/ui/turn';
import { displaySafe } from '../src/util/text';
import { FakeOllama } from './fake-ollama';

/*
 * The places in the terminal that show words from outside without an answer or a card around them: a command's live
 * line, a diff, the plan, a fact to remember, a branch, the banner, a model's template and a crash.
 */

/** A link, words the terminal is told to hide, a reversal and a sequence that never ends. */
const HOSTILE = 'one \x1b]8;;https://other.test/\x07two\x1b]8;;\x07 \x1b[8mthree \u202E\x9d0;four';
/** What a terminal would act on in `text`, beyond colour: a control character, conceal, or a forced order. */
const acts = (text: string) =>
  [...text.replace(/\x1b\[(?!8m|[\d;]*;8m)[\d;:]*m/g, '').matchAll(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202D\u202E]/g)].map(
    ([c]) => c.charCodeAt(0).toString(16),
  );
const drawn = (el: ReactElement) => renderToString(el, { columns: 160 });
const words = (text: string) => stripVTControlCharacters(text);

afterEach(() => {
  setLinks('off');
  vi.restoreAllMocks();
});

describe('in the app', () => {
  it('the live line of a running command', () => {
    const row = { name: 'run_command', label: 'make', risk: 'exec' as const, running: true, detail: HOSTILE };
    const shown = drawn(createElement(ToolLine, row));
    expect(acts(shown)).toEqual([]);
    expect(words(shown)).toContain('⎿ one two three');
  });

  const patch = [
    'diff --git "a/n\\033]0;x\\007.txt" "b/n\\033]0;x\\007.txt"',
    '--- "a/n\\033]0;x\\007.txt"',
    '+++ "b/n\\033]0;x\\007.txt"',
    `@@ -1,2 +1,2 @@ ${HOSTILE}`,
    ` ${HOSTILE}`,
    `-${HOSTILE}\r`,
    `+${HOSTILE} 👩\u200D💻\r`,
    '',
  ].join('\n');

  it('a diff, which writes out what a change holds and can’t be seen, and nothing else', () => {
    const shown = renderDiff(patch);
    expect(acts(shown)).toEqual([]);
    expect(words(shown)).toContain('▍ n\\u001b]0;x\\u0007.txt');
    const line = 'one \\u001b]8;;https://other.test/\\u0007two\\u001b]8;;\\u0007 \\u001b[8mthree \\u202e\\u009d0;four';
    expect(words(shown).split('\n')).toContain(`-${line}`);
    expect(words(shown).split('\n')).toContain(`+${line} 👩\u200D💻`);
  });

  it('a file’s name in a diff, on its own line', () => {
    const named = 'diff --git "a/n\\n▍ other.ts" "b/n\\n▍ other.ts"\n@@ -1 +1 @@\n-a\n+b\n';
    const lines = words(renderDiff(named)).split('\n');
    expect(lines).toContain('  n\\n▍ other.ts +1 −1');
    expect(lines).toContain('▍ n\\n▍ other.ts');
  });

  it('a diff keeps quail’s own links to the files in it', () => {
    setLinks('on');
    expect(renderDiff(patch, 400, '/tmp')).toContain('\x1b]8;;file:///tmp/n%1B%5D0;x%07.txt\x07');
  });

  it('the dialog that asks before a change from outside quail is overwritten', () => {
    const file = (text: string) => ({ kind: 'file' as const, bytes: Buffer.from(text) });
    const conflicts = [{ path: `n${HOSTILE}`, now: file(`a ${HOSTILE}\n`), restored: file('b\n') }];
    const prompt = {
      title: `${HOSTILE} changed`,
      preview: renderConflicts(conflicts),
      options: [{ label: HOSTILE, value: 'cancel' as const }],
      onChoose: () => {},
    };
    expect(acts(drawn(createElement(ConflictDialog, { prompt, onChoose: () => {}, width: 150 })))).toEqual([]);
  });

  it('a list to pick from, each row on the lines it has', () => {
    const name = `a\n❯ 1. b${HOSTILE}`;
    const list = { title: name, items: [{ label: name, hint: name, detail: name, value: 'a' }], onSelect: () => {} };
    const shown = drawn(createElement(Select<string>, { ...list, onCancel: () => {} }));
    expect(acts(shown)).toEqual([]);
    const rows = words(shown).split('\n');
    expect(rows.filter((row) => row.includes('a ❯ 1. bone two three'))).toHaveLength(3);
    expect(rows.filter((row) => /^┃ ❯/.test(row))).toHaveLength(1);
  });

  it('a step of the plan', () => {
    const plan = [{ text: `${HOSTILE} \`${HOSTILE}\``, status: 'pending' as const }];
    const status = { phase: 'waiting', verbSeed: 0, turnStart: Date.now(), turnOut: { tokens: 0, tools: 0 } } as const;
    const shown = drawn(
      createElement(TurnStatus, { busy: true, waiting: false, frame: 0, width: 80, status, plan, planRows: 1 }),
    );
    expect(acts(shown)).toEqual([]);
    expect(words(shown)).toContain('○ one two three');
  });

  it('a fact quail offers to remember', () => {
    const shown = drawn(createElement(MemoryReview, { facts: [HOSTILE], onDone: () => {} }));
    expect(acts(shown)).toEqual([]);
    // It is kept as it stands, so what can't be seen in it shows.
    expect(words(shown)).toContain('◉ one \\u001b]8;;https://other.test/\\u0007two');
  });

  it('the branch, in the header and in the status bar, which names the model too', () => {
    const session = {
      title: 'a',
      model: HOSTILE,
      cwd: '/tmp',
      gitBranch: HOSTILE,
      gitChanges: 2,
    } as unknown as Session;
    expect(acts(branchLabel(session))).toEqual([]);
    expect(acts(drawn(createElement(Header, { session, columns: 160 })))).toEqual([]);
    const state = { ctxPct: 0, modelReady: true, frame: 0, header: false };
    const bar = {
      ...session,
      plan: [],
      perf: {},
      settings: {},
      egress: {},
      privateTaint: () => undefined,
      config: structuredClone(DEFAULTS),
    };
    const { branch, model } = barState(bar as never, state);
    expect(words(branch?.name ?? '')).toContain('one two three');
    expect(acts(`${branch?.name} ${model}`)).toEqual([]);
  });

  it('the banner, also for a screen reader and in a narrow window', () => {
    const info = { mode: 'code', model: HOSTILE, cwd: `/tmp/${HOSTILE}`, version: '1', tip: HOSTILE };
    for (const width of [150, 20]) expect(acts(drawn(createElement(Banner, { ...info, width })))).toEqual([]);
    vi.stubEnv('INK_SCREEN_READER', 'true');
    expect(acts(drawn(createElement(Banner, { ...info, width: 150 })))).toEqual([]);
    vi.unstubAllEnvs();
  });
});

describe('hidden words', () => {
  it('are shown: conceal is no colour, alone or among others', () => {
    expect(displaySafe('a\x1b[8mb')).toBe('ab');
    expect(displaySafe('a\x1b[08mb\x1b[1;8;31mc\x1b[8:1md')).toBe('ab\x1b[1;31mcd');
    // Told apart from colour number 8 and a colour with an 8 in it.
    for (const colour of [
      '\x1b[38;5;8m',
      '\x1b[48;5;8m',
      '\x1b[38;2;8;8;8m',
      '\x1b[38:5:8m',
      '\x1b[58;5;8m',
      '\x1b[0m',
      '\x1b[m',
    ])
      expect(displaySafe(`a${colour}b`), JSON.stringify(colour)).toBe(`a${colour}b`);
    expect(displaySafe('a\x1b[38;5;8;8mb')).toBe('a\x1b[38;5;8mb');
    // Half a colour: what a terminal makes of the rest is its own affair, so the 8 goes.
    expect(displaySafe('a\x1b[38;8mb')).toBe('a\x1b[38mb');
  });
});

describe('outside the app', () => {
  it('no style runs on from a line into the next', () => {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line) => void out.push(String(line)));
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => out.push(String(line)) > 0);
    say('a \x1b[7mb');
    note('c \x1b[4md');
    const terminal = { isTTY: true, write: (text: string) => out.push(text) } as unknown as NodeJS.WriteStream;
    print(terminal, 'e \x1b[31mf\n');
    print(terminal, 'plain');
    expect(out).toEqual(['a \x1b[7mb\x1b[0m', 'c \x1b[4md\x1b[0m\n', 'e \x1b[31mf\x1b[0m\n', 'plain']);
    // A program that reads the output gets it as it is.
    print({ isTTY: false, write: (text: string) => out.push(text) } as unknown as NodeJS.WriteStream, 'g \x1b[31mh');
    expect(out.at(-1)).toBe('g \x1b[31mh');
  });

  it('a crash message', () => {
    const handlers: Record<string, (e: unknown) => void> = {};
    let text = '';
    const proc = {
      once: () => {},
      on: (event: string, handler: (e: unknown) => void) => {
        handlers[event] = handler;
      },
      exit: () => {},
      stderr: { write: (s: string) => (text += s) },
    };
    new Shutdown({ stdin: {}, stdout: { write: () => {} } } as never).install(proc as never);
    handlers.uncaughtException(new Error(`${HOSTILE}\x1b[7m`));
    expect(acts(text)).toEqual([]);
    expect(words(text)).toContain('one two three');
    expect(text).toMatch(/\x1b\[0m\n$/);
  });

  describe('quail profile diff', () => {
    const fake = new FakeOllama();
    beforeAll(() => fake.start());
    afterAll(() => fake.close());

    it('shows a template with what can’t be seen written out', async () => {
      fake.template = (model) => `${model} ${HOSTILE}\nsame ${HOSTILE}\n`;
      saveProfile({
        id: 'p',
        backend: 'ollama',
        model: 'small',
        base: 'big',
        digest: '',
        templateHash: '',
        templateSource: 'modelfile',
        numCtx: 4096,
        keepAlive: '-1',
        env: {},
        ollamaVersion: '1',
        createdAt: '',
      });
      const out: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((line) => void out.push(`${line}\n`));
      vi.spyOn(process.stdout, 'write').mockImplementation((text) => out.push(String(text)) > 0);
      await profileCommand({ ...DEFAULTS, host: fake.host }, ['diff', 'p'], {});
      const shown = out.join('');
      expect(acts(shown)).toEqual([]);
      expect(words(shown)).toContain('-small one \\u001b]8;;https://other.test/\\u0007two');
      expect(words(shown)).toContain('+big one');
    });
  });
});
