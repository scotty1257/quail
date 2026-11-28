import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LSP_FAILURE_TTL_MS, lspClock, lspFor } from '../src/lsp';

/** An override that "starts" a language server which exits at once with `code`. */
const exitsWith = (code: number) => ({ ts: `${process.execPath} -e process.exit(${code})` });

describe('a language server that failed to start', () => {
  const realNow = lspClock.now;
  afterEach(() => {
    lspClock.now = realNow;
  });

  it('is retried once the cached failure expires', async () => {
    let now = 1_000_000;
    lspClock.now = () => now;
    const cwd = mkdtempSync(join(tmpdir(), 'quail-lsp-'));
    await expect(lspFor(cwd, 'a.ts', exitsWith(3))).rejects.toThrow(/code 3/);
    // Within the window the cached reason comes back, without starting the (different) server.
    now += LSP_FAILURE_TTL_MS - 1;
    await expect(lspFor(cwd, 'a.ts', exitsWith(4))).rejects.toThrow(/code 3/);
    // After it, quail tries again: one slow cold start doesn't mean no diagnostics until restart.
    now += 2;
    await expect(lspFor(cwd, 'a.ts', exitsWith(4))).rejects.toThrow(/code 4/);
  });
});
