// biome-ignore-all lint/suspicious/noExplicitAny: a fake of Electron and a page script, typed loosely like test/desktop-quit.test.ts
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type BuildOptions, build } from 'esbuild';

interface PageSize {
  width: number;
  height: number;
}
const PAGE_SIZE: PageSize = { width: 800, height: 600 };

/** A page to run a script in: the code it bundles as `T`, its body and styles, and the script. */
interface PageRun {
  entry: Pick<BuildOptions, 'entryPoints' | 'stdin' | 'external' | 'loader'>;
  body: string;
  css?: string;
  /** The page's own width and height, 800 by 600 when it doesn't matter. */
  size?: PageSize;
  /** The page acts as the window in front does, though it is hidden: a change of focus sends its events. */
  focused?: boolean;
  /** Runs in the page with `T` and `wait()`; returns a JSON value. A throw fails the test with its message. */
  script: string;
}

/*
 * Runs a page's code in a real layout engine: a hidden Electron window with a temp profile. It is for what the fake
 * document can't do (a canvas, ranges, highlights, scrolling), and only on macOS, where the app runs: tests using it
 * are `describe.runIf(process.platform === 'darwin')`.
 */
export async function inPage({ entry, body, css = '', size = PAGE_SIZE, focused, script }: PageRun): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), 'q-page-'));
  await build({
    ...entry,
    outfile: join(dir, 'page.js'),
    bundle: true,
    format: 'iife',
    globalName: 'T',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.wasm': 'binary', ...entry.loader },
    logLevel: 'silent',
  });
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8"><style>${css}</style>${body}<script src="page.js"></script>`,
  );
  writeFileSync(join(dir, 'main.cjs'), pageMain(dir, script, size, focused));
  const { stdout } = await promisify(execFile)(electronBinary(), [join(dir, 'main.cjs')], {
    // macOS finds the home folder by CFFIXED_USER_HOME; with HOME alone Electron would use the owner's own.
    env: { HOME: dir, CFFIXED_USER_HOME: dir, PATH: '/usr/bin:/bin' },
    timeout: 40_000,
  }).catch((e) => {
    // The answer counts once it is printed: macOS now and then kills Electron as it closes its window on the way out.
    if (String(e.stdout).split('@@').length < 3) throw e;
    return e;
  });
  const out = JSON.parse(stdout.split('@@')[1]);
  if (out.error) throw new Error(out.error);
  return out.value;
}

/** The path of the Electron binary in node_modules. */
export function electronBinary(): string {
  return createRequire(resolve('package.json'))('electron') as unknown as string;
}

/**
 * The main process of `inPage`'s Electron: loads `dir`'s index.html, runs `script` in it and prints its answer. When the
 * test run is killed first, printing fails with EPIPE; unhandled, Electron would show that in an error dialog.
 */
export function pageMain(dir: string, script: string, size: PageSize = PAGE_SIZE, focused = false): string {
  return `const { app, BrowserWindow } = require('electron');
process.stdout.on('error', () => app.exit(1));
app.setPath('userData', ${JSON.stringify(join(dir, 'ud'))});
app.dock?.hide();
// So a script can call gc() and see what is really let go.
app.commandLine.appendSwitch('js-flags', '--expose-gc');
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, useContentSize: true, width: ${size.width}, height: ${size.height} });
  await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
  if (${focused}) {
    win.webContents.debugger.attach();
    await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
  }
  const out = await win.webContents.executeJavaScript(${JSON.stringify(`(async () => {
    const wait = () => new Promise((r) => setTimeout(r, 200));
    ${script}
  })()`)}, true).then((value) => ({ value }), (e) => ({ error: String(e?.stack ?? e) }));
  process.stdout.write('@@' + JSON.stringify(out) + '@@');
  app.exit(0);
});`;
}

/**
 * Runs web/src/terminal/emulator.ts, the real one with the real ghostty WASM: `script` runs in the page with `emu`,
 * `size` (its columns and rows), `box` (its element) and `sent`, what it has sent the shell so far. `mouse(type, col, row)`
 * sends a mouse event to whatever is over that cell of the screen, as the real mouse would. The page's clipboard is a stub that records into `copies`: a test must never touch the clipboard of the Mac it runs on.
 * `another(onFail)` opens a second emulator like it in an element of its own, `{ emu, box }`.
 * `eachInstance(fn)` calls `fn` with the exports of every instance of the library made from there on, and what `fn`
 * returns, if anything, takes their place; a throw makes the instance fail.
 * `scrollback` is the emulator's own option, and `width` the pane's, in pixels.
 */
export function inTerminal(script: string, o: { scrollback?: number; width?: number } = {}): Promise<any> {
  return inPage({
    entry: { entryPoints: ['web/src/terminal/emulator.ts'] },
    body: `<div id=t style="width:${o.width ?? 640}px;height:400px"></div>`,
    script: `
    // The same pixels on every screen: at a scale of 1 a thin line is spread over two rows, in a paler colour.
    Object.defineProperty(window, 'devicePixelRatio', { value: 2 });
    const copies = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => void copies.push(text) } });
    document.execCommand = (command) => void copies.push('execCommand ' + command);
    const ansi = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'];
    const named = ansi.flatMap((name) => [name, 'bright' + name[0].toUpperCase() + name.slice(1)]);
    const c = { ...Object.fromEntries(named.map((name) => [name, '#777777'])), red: '#cc0000', foreground: '#000000', background: '#ffffff', cursor: '#000000', cursorAccent: '#ffffff', selectionBackground: '#cccccc', selectionForeground: '#000000' };
    const box = document.getElementById('t');
    // A failure of the library fails the test, unless the test asks to hear of it.
    const open = (at, onFail = (e) => { throw e; }) =>
      T.createEmulator(at, { colors: c, fontFamily: 'Menlo', fontSize: 13, scrollback: ${o.scrollback}, onFail });
    const another = async (onFail) => {
      const at = box.cloneNode(false);
      document.body.appendChild(at);
      const made = await open(at, onFail);
      made.fit();
      return { emu: made, box: at };
    };
    const eachInstance = (fn) => {
      const { Instance } = WebAssembly;
      WebAssembly.Instance = function (...from) {
        const { exports } = new Instance(...from);
        return { exports: fn(exports) ?? exports };
      };
    };
    const emu = await open(box);
    const size = emu.fit();
    const sent = [];
    emu.onData((data) => sent.push(data));
    const mouse = (type, col, row, init = {}) => {
      const grid = box.querySelector('canvas').getBoundingClientRect();
      const clientX = grid.left + ((col + 0.5) * grid.width) / size.cols;
      const clientY = grid.top + ((row + 0.5) * grid.height) / size.rows;
      const over = document.elementFromPoint(clientX, clientY) ?? document.documentElement;
      over.dispatchEvent(new MouseEvent(type, { clientX, clientY, bubbles: true, cancelable: true, ...init }));
    };
    const click = (col, row, init) => ['mousedown', 'mouseup', 'click'].forEach((type) => mouse(type, col, row, init));
    const drag = (from, to) => {
      mouse('mousedown', ...from);
      mouse('mousemove', ...to);
      mouse('mouseup', ...to);
      mouse('click', ...to);
    };
    ${script}`,
  });
}
