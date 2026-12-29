import { mkdtempSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { Ghostty, type GhosttyCell } from 'ghostty-web';
import { createElement } from 'react';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Config, DEFAULTS, type Mode } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { createSession } from '../src/modes';
import { FakeOllama, type FakeRequest, held, type Reply } from './fake-ollama';

/*
 * The app with --inline, where quail prints into the terminal's own scrollback. What Ink writes goes to a real
 * terminal emulator, because only a terminal knows what a redraw leaves on the screen, and behind above the window.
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
function terminal(columns: number, height: number) {
  let rows = height;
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
  /** The lines a person sees without scrolling. */
  const screen = () => lines().slice(-rows);
  /** Makes the window `to` rows high. Returns how many rows the terminal itself then keeps above it. */
  const resize = (to: number) => {
    rows = to;
    vt.resize(columns, to);
    const above = lines().length - to;
    stdout.rows = to;
    stdout.emit('resize');
    return above;
  };
  return { stdin, stdout, lines, screen, resize };
}

/** An inline quail in a terminal of its own that has just been asked something; `reply` answers its requests. */
function open(
  mode: Mode,
  columns: number,
  rows: number,
  reply: (req: FakeRequest) => Reply,
  ui: Partial<Config['ui']> = {},
): ReturnType<typeof terminal> & { close: () => void } {
  // The conversation's title is asked for too, in a request without tools.
  fake.responder = (req) => (req.tools?.length ? reply(req) : { content: 'A title' });
  const config: Config = {
    ...structuredClone(DEFAULTS),
    host: fake.host,
    grounding: 'off',
    checkpoints: false,
    local: { ...DEFAULTS.local, start: false },
    memory: { ...DEFAULTS.memory, capture: 'off' },
    models: { ...DEFAULTS.models, [mode]: 'small', fast: 'small', heavy: 'small' },
    ui: { ...DEFAULTS.ui, notify: false, ...ui },
  };
  const cwd = mkdtempSync(join(tmpdir(), 'quail-app-inline-cwd-'));
  const session = createSession({ config, mode, cwd, model: 'small' });
  const vt = terminal(columns, rows);
  const props = { session, version: 'test', showBanner: false, initialPrompt: { text: 'go on' } };
  const app = render(createElement(App, props), {
    ...inkOptions(false, false),
    stdin: vt.stdin,
    stdout: vt.stdout,
    patchConsole: false,
  });
  return { ...vt, close: () => app.unmount() };
}

const soon = (check: () => void) => vi.waitFor(check, { timeout: 20_000 });
const finished = (lines: string[]) => lines.some((l) => l.includes('tok/s ·'));

/** Everything in the terminal once `answer` has streamed in full. */
async function answered(answer: string, columns: number, rows: number, delayMs = 3): Promise<string[]> {
  const quail = open('chat', columns, rows, () => ({ content: answer, delayMs }));
  try {
    // The turn's numbers are the last thing it prints.
    await soon(() => expect(finished(quail.lines())).toBe(true));
    return quail.lines();
  } finally {
    quail.close();
  }
}

/** Types rows of a message, with alt+enter between them. */
function typeRows(stdin: NodeJS.ReadStream, rows: string[]) {
  const keys = stdin as unknown as PassThrough;
  for (const [i, row] of rows.entries()) {
    if (i) keys.write('\x1b\r');
    keys.write(row);
  }
}

describe('a streamed answer with --inline', { timeout: 30_000 }, () => {
  // First in the file: Mermaid is loaded once in a process, and this is about the chart that comes before it is.
  it('draws a flowchart that arrives faster than Mermaid loads', async () => {
    const chart = '```mermaid\nflowchart TD\n  A[Ask] --> B[Answer]\n```';
    const printed = (await answered(`Here:\n\n${chart}\n\nThat is all.\n`, 80, 30, 0)).join('\n');
    expect(printed).toContain('▼');
    expect(printed).not.toContain('-->');
  });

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

  it('keeps each line once while a message is typed and the list of commands opens and closes', async () => {
    const items = Array.from({ length: 40 }, (_, i) => `item ${i + 1} with some words`);
    const list = (part: string[]) => part.map((item) => `- ${item}\n`).join('');
    const { until, release } = held();
    const quail = open('chat', 100, 24, () => ({
      first: list(items.slice(0, 30)),
      until,
      content: list(items.slice(30)),
    }));
    const shows = (text: string) => soon(() => expect(quail.screen().join('\n')).toContain(text));
    try {
      await shows('item 30');
      for (let time = 0; time < 4; time++) {
        typeRows(quail.stdin, ['/']);
        await shows('/help');
        typeRows(quail.stdin, ['\x7f']);
        await shows('to interrupt)');
      }
      typeRows(quail.stdin, ['typed 1', 'typed 2', 'typed 3']);
      await shows('typed 3');
      release();
      await soon(() => expect(finished(quail.lines())).toBe(true));
      const printed = quail.lines().map((line) => line.replace('◆', ' ').trim());
      expect(items.filter((item) => printed.filter((l) => l === `• ${item}`).length !== 1)).toEqual([]);
    } finally {
      quail.close();
    }
  });
});

describe('a message sent into the running turn with --inline', { timeout: 30_000 }, () => {
  it.each([
    ['', 'on the screen'],
    ['true', 'to a screen reader'],
  ])('says how, and then that it goes in (INK_SCREEN_READER=%s: %s)', async (reader) => {
    vi.stubEnv('INK_SCREEN_READER', reader);
    const { until, release } = held();
    const step = { tool_calls: [{ function: { name: 'list_files', arguments: {} } }], until };
    const quail = open('code', 100, 24, (req) =>
      req.messages.some((m) => m.role === 'tool') ? { content: 'Tabs it is.' } : step,
    );
    const shows = (text: string) => soon(() => expect(quail.screen().join('\n')).toContain(text));
    const type = async (keys: string) => {
      typeRows(quail.stdin, [keys]);
      await new Promise((r) => setTimeout(r, LET_GO_MS + 50));
    };
    try {
      await shows('esc to interrupt');
      await type('use tabs');
      await type('\r');
      await shows('enter to send it now');
      await type('\r');
      await shows('goes in after this step');
      release();
      await shows('Tabs it is.');
      const printed = quail.lines().join('\n');
      expect(printed.indexOf('use tabs')).toBeGreaterThan(printed.indexOf('List'));
      expect(printed).not.toContain('goes in after this step');
      expect(printed).not.toContain('Interrupted');
    } finally {
      release();
      quail.close();
      vi.stubEnv('INK_SCREEN_READER', undefined);
    }
  });
});

describe('a window made shorter while an answer streams, with --inline', { timeout: 30_000 }, () => {
  const items = Array.from({ length: 60 }, (_, i) => `item ${i + 1} with some words`);
  const list = (part: string[]) => part.map((item) => `- ${item}\n`).join('');

  /** Streams 50 items in a window of 40 rows, hands the terminal over, then streams the rest. */
  async function streamed(ui: Partial<Config['ui']>, during: (quail: ReturnType<typeof open>) => Promise<void>) {
    const { until, release } = held();
    const reply = { first: list(items.slice(0, 50)), until, content: list(items.slice(50)) };
    const quail = open('chat', 100, 40, () => reply, ui);
    try {
      await soon(() => expect(quail.screen().join('\n')).toContain('item 50 '));
      await during(quail);
      release();
      await soon(() => expect(finished(quail.lines())).toBe(true));
      const printed = quail.lines().map((line) => line.replace('◆', ' ').trim());
      return items.map((item) => printed.filter((line) => line === `• ${item}`).length);
    } finally {
      quail.close();
    }
  }

  it('leaves no copies but the rows that the terminal itself moves into its scrollback', async () => {
    let moved = 0;
    const copies = await streamed({}, async (quail) => {
      moved = quail.resize(24);
    });
    expect(copies.reduce((sum, times) => sum + times - 1, 0)).toBeLessThanOrEqual(moved);
  });

  it('leaves the scrollback from before quail alone, also when a new width may wipe it', async () => {
    let moved = 0;
    const copies = await streamed({ preserveScrollback: false }, async (quail) => {
      moved = quail.resize(24);
      await new Promise((ok) => setTimeout(ok, 200)); // the resize settles after 80 ms
      expect(quail.lines().length - 24).toBeGreaterThanOrEqual(moved);
    });
    expect(copies.reduce((sum, times) => sum + times - 1, 0)).toBeLessThanOrEqual(moved);
  });
});

describe('what has to be read before a key is pressed, with --inline', { timeout: 30_000 }, () => {
  it.each([
    [100, 24],
    [100, 40],
  ])('the answers to a command of 32 lines are on the screen, at %ix%i', async (columns, rows) => {
    const command = ["cat > notes.txt <<'END'", ...Array.from({ length: 30 }, (_, i) => `note ${i + 1}`), 'END'];
    const quail = open('code', columns, rows, () => ({
      content: 'Writing them down.',
      tool_calls: [{ function: { name: 'run_command', arguments: { command: command.join('\n') } } }],
    }));
    try {
      await soon(() => {
        const screen = quail.screen().join('\n');
        for (const line of ['Do you want to proceed?', '1. Yes', '2. Edit the command first', '3. No, tell quail'])
          expect(screen).toContain(line);
      });
    } finally {
      quail.close();
    }
  });

  it('the end of a message of 30 rows stays on the screen while it is typed', async () => {
    const quail = open('chat', 100, 24, () => ({ content: 'Ready.' }));
    try {
      await soon(() => expect(finished(quail.lines())).toBe(true));
      typeRows(
        quail.stdin,
        Array.from({ length: 30 }, (_, i) => `typed row ${i + 1}`),
      );
      await soon(() => expect(quail.screen().join('\n')).toContain('typed row 30'));
    } finally {
      quail.close();
    }
  });
});
