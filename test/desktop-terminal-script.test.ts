import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadNodePty, TerminalManager } from '../electron/terminal';

describe.runIf(process.platform === 'darwin')('Quit while a shell script runs in the terminal', () => {
  it('counts the terminal as busy', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'q-'));
    const script = join(dir, 'deploy.sh');
    writeFileSync(script, '#!/bin/zsh\nsleep 20\n');
    chmodSync(script, 0o755);
    const manager = new TerminalManager({
      spawn: () => loadNodePty(createRequire(import.meta.url)),
      env: () => ({ SHELL: '/bin/zsh', HOME: dir, ZDOTDIR: dir, PATH: '/usr/bin:/bin' }),
    });
    let type: (data: unknown) => void = () => {};
    let out = '';
    const opened = manager.open(1, { cwd: dir, cols: 80, rows: 24 }, [dir], () => ({
      post: (m) => {
        if (typeof m === 'string') out += m;
      },
      onMessage: (fn) => {
        type = fn;
      },
      onClose: () => {},
      close: () => {},
    }));
    expect(opened.ok).toBe(true);
    try {
      await new Promise((r) => setTimeout(r, 800));
      type(`${script}\r`);
      await new Promise((r) => setTimeout(r, 1000));
      await vi.waitFor(() => expect(out).toContain('deploy.sh'), 10_000);
      await vi.waitFor(() => expect(manager.hasBusyTerminal()).toBe(true), 10_000);
    } finally {
      manager.closeAll();
    }
  }, 15_000);
});
