import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Ghostty, type GhosttyCell } from 'ghostty-web';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS } from '../src/config';
import { createSession } from '../src/modes';
import { FakeOllama } from './fake-ollama';

/*
 * A streamed answer with --inline, where quail prints into the terminal's own scrollback. What Ink writes goes to a
 * real terminal emulator, because only a terminal knows what a redraw leaves behind above the window.
 */

// Ink draws only the last frame when the CI variable is set (GitHub Actions sets it), and reads it on import.
vi.stubEnv('CI', 'false');
vi.stubEnv('CONTINUOUS_INTEGRATION', 'false');
const { render } = await import('ink');
const { App } = await import('../src/ui/app');
const { inkOptions } = await import('../src/ui/inkoptions');

const fake = new FakeOllama();
let ghostty: Ghostty;

beforeAll(async () => {
  const data = mkdtempSync(join(tmpdir(), 'quail-app-inline-'));
  vi.stubEnv('QUAIL_DATA_DIR', data);
  vi.stubEnv('QUAIL_DB', join(data, 't.db'));
  await fake.start();
  const wasm = readFileSync(createRequire(import.meta.url).resolve('ghostty-web/ghostty-vt.wasm'));
  ghostty = new Ghostty((await WebAssembly.instantiate(wasm, { env: { log: () => {} } })).instance);
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});

/** A terminal for Ink to draw to and read keys from, and every line it holds, the scrollback's first. */
function terminal(columns: number, rows: number) {
  const stdin = new PassThrough() as unknown as NodeJS.ReadStream;
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdin.ref = () => stdin;
  stdin.unref = () => stdin;
  const vt = ghostty.createTerminal(columns, rows, { scrollbackLimit: 1_000_000 });
  const stdout = new PassThrough() as unknown as NodeJS.WriteStream;
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  // A terminal driver turns the bare line feeds a program writes into carriage return and line feed.
  stdout.write = ((chunk: string) => {
    if (chunk) vt.write(String(chunk).replace(/\r?\n/g, '\r\n'));
    return true;
  }) as typeof stdout.write;
  const text = (cells: GhosttyCell[] | null) =>
    (cells ?? [])
      .filter((c) => c.width > 0)
      .map((c) => (c.codepoint ? String.fromCodePoint(c.codepoint) : ' '))
      .join('')
      .trimEnd();
  const lines = () => {
    vt.update();
    const above = Array.from({ length: vt.getScrollbackLength() }, (_, i) => text(vt.getScrollbackLine(i)));
    return [...above, ...Array.from({ length: rows }, (_, y) => text(vt.getLine(y)))];
  };
  return { stdin, stdout, lines };
}

/** Everything in the terminal once an inline chat has been asked something and `answer` has streamed in full. */
async function answered(answer: string, columns: number, rows: number): Promise<string[]> {
  // The conversation's title is asked for too, in a request without tools.
  fake.responder = (req) => (req.tools?.length ? { content: answer, delayMs: 3 } : { content: 'A title' });
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, chat: 'small', fast: 'small', heavy: 'small' },
    ui: { ...DEFAULTS.ui, notify: false },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-inline-cwd-'));
  const session = createSession({ config, mode: 'chat', cwd, model: 'small' });
  const { stdin, stdout, lines } = terminal(columns, rows);
  const props = { session, version: 'test', showBanner: false, initialPrompt: { text: 'go on' } };
  const app = render(createElement(App, props), { ...inkOptions(false), stdin, stdout, patchConsole: false });
  try {
    // The turn's numbers are the last thing it prints.
    await vi.waitFor(() => expect(lines().some((l) => l.includes('tok/s ·'))).toBe(true), { timeout: 20_000 });
    return lines();
  } finally {
    app.unmount();
  }
}

describe('a streamed answer with --inline', { timeout: 30_000 }, () => {
  it('keeps the indent of code that ends it', async () => {
    const printed = await answered('Run this:\n\n    quail doctor\n', 80, 24);
    const at = printed.findIndex((l) => l.includes('quail doctor'));
    expect(printed[at - 1].trim()).toBe('code');
  });

  it.each([
    [100, 24],
    [80, 12],
  ])('prints each line of an answer taller than the window once, at %ix%i', async (columns, rows) => {
    const items = Array.from({ length: 30 }, (_, i) => `item ${i + 1} with some words`);
    const answer = ['Here:', '', ...items.map((item) => `- ${item}`), '', 'The end.'].join('\n');
    const printed = (await answered(answer, columns, rows)).map((line) => line.trim());
    for (const line of ['◆ Here:', ...items.map((item) => `• ${item}`), 'The end.'])
      expect(
        printed.filter((l) => l === line),
        line,
      ).toHaveLength(1);
    // Nothing of the frames that were live while it streamed is left in the scrollback either.
    expect(printed.filter((line) => line.includes('esc to interrupt'))).toEqual([]);
  });
});
