// biome-ignore-all lint/suspicious/noExplicitAny: a fake of Electron and a page script, typed loosely like test/desktop-quit.test.ts
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { type BuildOptions, build } from 'esbuild';

/** A page to run a script in: the code it bundles as `T`, its body and styles, and the script. */
interface PageRun {
  entry: Pick<BuildOptions, 'entryPoints' | 'stdin' | 'external'>;
  body: string;
  css?: string;
  /** Runs in the page with `T` and `wait()`; returns a JSON value. A throw fails the test with its message. */
  script: string;
}

/*
 * Runs a page's code in a real layout engine: a hidden Electron window with a temp profile. It is for what the fake
 * document can't do (a canvas, ranges, highlights, scrolling), and only on macOS, where the app runs: tests using it
 * are `describe.runIf(process.platform === 'darwin')`.
 */
export async function inPage({ entry, body, css = '', script }: PageRun): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), 'q-page-'));
  await build({
    ...entry,
    outfile: join(dir, 'page.js'),
    bundle: true,
    format: 'iife',
    globalName: 'T',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.wasm': 'binary' },
    logLevel: 'silent',
  });
  writeFileSync(
    join(dir, 'index.html'),
    `<!doctype html><meta charset="utf-8"><style>${css}</style>${body}<script src="page.js"></script>`,
  );
  writeFileSync(join(dir, 'main.cjs'), pageMain(dir, script));
  const { stdout } = await promisify(execFile)(electronBinary(), [join(dir, 'main.cjs')], {
    env: { HOME: dir, PATH: '/usr/bin:/bin' },
    timeout: 40_000,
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
export function pageMain(dir: string, script: string): string {
  return `const { app, BrowserWindow } = require('electron');
process.stdout.on('error', () => app.exit(1));
app.setPath('userData', ${JSON.stringify(join(dir, 'ud'))});
app.dock?.hide();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
  const out = await win.webContents.executeJavaScript(${JSON.stringify(`(async () => {
    const wait = () => new Promise((r) => setTimeout(r, 200));
    ${script}
  })()`)}, true).then((value) => ({ value }), (e) => ({ error: String(e?.stack ?? e) }));
  process.stdout.write('@@' + JSON.stringify(out) + '@@');
  app.exit(0);
});`;
}

/**
 * Runs web/src/terminal/emulator.ts, the real one with the real ghostty WASM: `script` runs in the page with `emu` and
 * `size` (its columns and rows).
 */
export function inTerminal(script: string): Promise<any> {
  return inPage({
    entry: { entryPoints: ['web/src/terminal/emulator.ts'] },
    body: '<div id=t style="width:640px;height:400px"></div>',
    script: `
    const c = { foreground: '#000000', background: '#ffffff', cursor: '#000000', cursorAccent: '#ffffff', selectionBackground: '#cccccc', selectionForeground: '#000000' };
    const emu = await T.createEmulator(document.getElementById('t'), { colors: c, fontFamily: 'Menlo', fontSize: 13 });
    const size = emu.fit();
    ${script}`,
  });
}
