import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { Ghostty, type GhosttyCell } from 'ghostty-web';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadNodePty, type PtyProcess } from '../electron/terminal';
import { FakeOllama } from './fake-ollama';
import { tempDir } from './helpers';

const repo = resolve(import.meta.dirname, '..');
// In dist/ (ignored by git) so the bundle's imports resolve against node_modules, as headless.test.ts does.
const bundle = join(repo, 'dist', `suspend-test-${process.pid}.mjs`);
const fake = new FakeOllama();
let ghostty: Ghostty;
// Optional, like the desktop app's terminal: where it can't load, these skip with the reason.
const spawn = loadNodePty();
const ptyMissing = typeof spawn === 'string' ? spawn : undefined;

beforeAll(async () => {
  await build({
    entryPoints: [join(repo, 'src', 'cli.tsx')],
    outfile: bundle,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    packages: 'external',
    jsx: 'automatic',
    logLevel: 'error',
  });
  const wasm = readFileSync(createRequire(import.meta.url).resolve('ghostty-web/ghostty-vt.wasm'));
  ghostty = new Ghostty((await WebAssembly.instantiate(wasm, { env: { log: () => {} } })).instance);
  await fake.start();
}, 60_000);
afterAll(() => {
  rmSync(bundle, { force: true });
  fake.close();
});

const CONFIG = [
  'warmup = false',
  'grounding = "off"',
  '[models]',
  ...['ask', 'chat', 'code', 'work', 'heavy', 'fast'].map((role) => `${role} = "small"`),
  'embed = ""',
  '[local]',
  'start = false',
  'port = 9',
  '[memory]',
  'capture = "off"',
  '[ui]',
  'background = "dark"', // asked of the terminal otherwise, and nothing here would answer
].join('\n');

/**
 * Keeps the terminal with the shell until comeBack, then `fg`. In parentheses, or macOS's bash now and then prints
 * "child setpgid: Operation not permitted" for one of the sleeps, into the screen the test reads. WAIT""ING tells the
 * command's output from the command as typed.
 */
const HOLD_THEN_FG = 'echo WAIT""ING; (until [ -e "$BACK" ]; do sleep 0.05; done); fg\r';

/** The key typed while the shell waits, under WAITING: once in a while bash says the line above of the subshell too. */
const typedWhileWaiting = (key: string) => new RegExp(`^WAITING\\n(?:bash: child setpgid.*\\n)?${key}`, 'm');

/** The text of a row of the screen. */
const text = (cells: GhosttyCell[] | null) =>
  (cells ?? []).map((c) => (c.codepoint ? String.fromCodePoint(c.codepoint) : ' ')).join('');

/**
 * A shell in a real terminal, with quail as a command. `screen()` is what the terminal shows: Ink writes only the cells
 * that changed, so what quail prints says nothing by itself.
 */
function shell() {
  if (typeof spawn === 'string') throw new Error(spawn);
  const home = tempDir('suspend');
  mkdirSync(join(home, '.config', 'quail'), { recursive: true });
  writeFileSync(join(home, '.config', 'quail', 'config.toml'), CONFIG);
  const project = join(home, 'project');
  mkdirSync(project);
  const back = join(home, 'back');
  const [cols, rows] = [80, 24];
  const vt = ghostty.createTerminal(cols, rows);
  const pty: PtyProcess = spawn('/bin/bash', ['--norc', '--noprofile', '-i'], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: project,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      OLLAMA_HOST: fake.host,
      QUAIL_OLLAMA_BIN: join(home, 'no-ollama'),
      PS1: 'READY> ',
      NODE: process.execPath,
      QUAIL: bundle,
      BACK: back,
    },
  });
  pty.onData((data) => vt.write(data));
  const screen = () => {
    vt.update();
    return Array.from({ length: rows }, (_, y) => text(vt.getLine(y)).trimEnd()).join('\n');
  };
  return { pty, screen, project, comeBack: () => writeFileSync(back, '') };
}

describe.skipIf(ptyMissing !== undefined)(`ctrl+z and fg${ptyMissing ? ` (skipped: ${ptyMissing})` : ''}`, () => {
  it.each(['', '--inline'])(
    'takes a key typed before quail has the terminal back %s',
    async (flag) => {
      const { pty, screen, comeBack } = shell();
      const shows = (expected: RegExp) => vi.waitFor(() => expect(screen()).toMatch(expected), 15_000);
      try {
        await shows(/^READY>/m);
        pty.write(`"$NODE" "$QUAIL" chat ${flag}\r`);
        await shows(/Message quail/);
        pty.write('\x1a');
        await shows(/Stopped.*^READY>/ms);
        // The shell keeps the terminal until the key is in it, as it has it for a moment after a plain `fg`. The echo
        // says the key is there.
        pty.write(HOLD_THEN_FG);
        await shows(/^WAITING/m);
        pty.write('7');
        await shows(typedWhileWaiting('7'));
        comeBack();
        await shows(/› 7$/m);
        pty.write('8');
        await shows(/› 78$/m);
      } finally {
        pty.kill('SIGKILL');
      }
    },
    60_000,
  );

  it.each(['', '--inline'])(
    'sends no half-written message for an Enter pressed twice after fg %s',
    async (flag) => {
      const { pty, screen } = shell();
      const shows = (expected: RegExp) => vi.waitFor(() => expect(screen()).toMatch(expected), 15_000);
      try {
        await shows(/^READY>/m);
        pty.write(`"$NODE" "$QUAIL" chat ${flag}\r`);
        await shows(/Message quail/);
        pty.write('half');
        await shows(/› half$/m);
        pty.write('\x1a');
        await shows(/Stopped.*^READY>/ms);
        pty.write('fg\r\r');
        await shows(/› half$/m);
        pty.write('X');
        await shows(/› halfX$/m);
      } finally {
        pty.kill('SIGKILL');
      }
    },
    60_000,
  );

  it.each(['', '--inline'])(
    'lets no key typed before the question is on screen again answer it %s',
    async (flag) => {
      const write = { name: 'write_file', arguments: { path: 'made.txt', content: 'hi' } };
      fake.script = [{ tool_calls: [{ function: write }] }, { content: 'All done.' }];
      const { pty, screen, project, comeBack } = shell();
      const shows = (expected: RegExp) => vi.waitFor(() => expect(screen()).toMatch(expected), 15_000);
      try {
        await shows(/^READY>/m);
        pty.write(`"$NODE" "$QUAIL" code ${flag} "make a file"\r`);
        await shows(/1\. Yes/);
        pty.write('\x1a');
        await shows(/Stopped.*^READY>/ms);
        pty.write(`clear; ${HOLD_THEN_FG}`);
        await shows(/^WAITING/m);
        pty.write('y');
        await shows(typedWhileWaiting('y'));
        comeBack();
        await shows(/1\. Yes/);
        await new Promise((done) => setTimeout(done, 1000)); // longer than a key held down is waited for (LET_GO_MS)
        expect(existsSync(join(project, 'made.txt'))).toBe(false);
        pty.write('y');
        await shows(/All done\./);
        expect(existsSync(join(project, 'made.txt'))).toBe(true);
      } finally {
        pty.kill('SIGKILL');
      }
    },
    60_000,
  );
});
