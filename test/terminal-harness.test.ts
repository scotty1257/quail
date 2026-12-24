import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { electronBinary, pageMain } from './terminal-harness';

describe.runIf(process.platform === 'darwin')("the page tests' hidden Electron window", () => {
  it('quits without an error dialog when the test run that opened it is gone', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-orphan-'));
    const dialogs = join(dir, 'dialogs.txt');
    writeFileSync(join(dir, 'index.html'), '<!doctype html>');
    // Electron reports an uncaught error through showErrorBox; writing it to a file keeps the dialog off the screen.
    writeFileSync(
      join(dir, 'main.cjs'),
      `require('electron').dialog.showErrorBox = (title, text) =>
  require('node:fs').appendFileSync(${JSON.stringify(dialogs)}, title + ': ' + text);
${pageMain(dir, 'return 1;')}`,
    );
    const child = spawn(electronBinary(), [join(dir, 'main.cjs')], {
      env: { HOME: dir, PATH: '/usr/bin:/bin' },
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 40_000,
    });
    const exited = once(child, 'exit');
    // Closes the reading end of its stdout, as the death of the test run does.
    child.stdout.destroy();
    const [, signal] = await exited;
    const shown = existsSync(dialogs) ? readFileSync(dialogs, 'utf8') : '';
    rmSync(dir, { recursive: true, force: true });
    expect(shown).toBe('');
    expect(signal).toBeNull();
  }, 60_000);
});
