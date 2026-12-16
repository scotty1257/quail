// biome-ignore-all lint/suspicious/noExplicitAny: a fake of Electron and a page script, typed loosely like test/desktop-quit.test.ts
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { build } from 'esbuild';

/*
 * Runs web/src/terminal/emulator.ts, the real one with the real ghostty WASM, in a hidden Electron window with a
 * temp profile: `script` runs in the page with `emu` and `size` (its columns and rows) and returns a JSON value.
 * Only on macOS, where the app runs; tests using it are `describe.runIf(process.platform === 'darwin')`.
 */
export async function inTerminal(script: string): Promise<any> {
  const dir = mkdtempSync(join(tmpdir(), 'q-term-'));
  await build({
    entryPoints: ['web/src/terminal/emulator.ts'],
    outfile: join(dir, 'terminal.js'),
    bundle: true,
    format: 'iife',
    globalName: 'T',
    loader: { '.wasm': 'binary' },
    logLevel: 'silent',
  });
  writeFileSync(
    join(dir, 'index.html'),
    '<!doctype html><div id=t style="width:640px;height:400px"></div><script src="terminal.js"></script>',
  );
  writeFileSync(
    join(dir, 'main.cjs'),
    `const { app, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(join(dir, 'ud'))});
app.dock?.hide();
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 800, height: 600 });
  await win.loadFile(${JSON.stringify(join(dir, 'index.html'))});
  const out = await win.webContents.executeJavaScript(${JSON.stringify(`(async () => {
    const c = { foreground: '#000000', background: '#ffffff', cursor: '#000000', cursorAccent: '#ffffff', selectionBackground: '#cccccc', selectionForeground: '#000000' };
    const emu = await T.createEmulator(document.getElementById('t'), { colors: c, fontFamily: 'Menlo', fontSize: 13 });
    const size = emu.fit();
    const wait = () => new Promise((r) => setTimeout(r, 200));
    ${script}
  })()`)}, true);
  process.stdout.write('@@' + JSON.stringify(out) + '@@');
  app.exit(0);
});`,
  );
  const electron = createRequire(resolve('package.json'))('electron') as unknown as string;
  const { stdout } = await promisify(execFile)(electron, [join(dir, 'main.cjs')], {
    env: { HOME: dir, PATH: '/usr/bin:/bin' },
    timeout: 40_000,
  });
  return JSON.parse(stdout.split('@@')[1]);
}
