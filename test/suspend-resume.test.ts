import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const back = join(home, 'back');
  const [cols, rows] = [80, 24];
  const vt = ghostty.createTerminal(cols, rows);
  const pty: PtyProcess = spawn('/bin/bash', ['--norc', '--noprofile', '-i'], {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: home,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      OLLAMA_HOST: fake.host,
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
  return { pty, screen, comeBack: () => writeFileSync(back, '') };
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
        // says the key is there; WAIT""ING tells the command's output from the command as typed.
        pty.write('echo WAIT""ING; until [ -e "$BACK" ]; do sleep 0.05; done; fg\r');
        await shows(/^WAITING/m);
        pty.write('7');
        await shows(/^WAITING\n7/m);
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
});
