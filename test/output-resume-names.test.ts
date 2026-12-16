import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from './helpers';

describe('saved full outputs across a restart', () => {
  it('a resumed session does not overwrite the file the history points at', async () => {
    const dir = tempDir('scratch');
    const run = async (word: string) => {
      vi.resetModules(); // a new quail process resuming the same session id
      const { capOutput } = await import('../src/tools/output');
      return capOutput(`${word}\n`.repeat(20000), { tool: 'run_command', maxTokens: 500, scratchDir: dir });
    };
    const before = await run('first');
    const after = await run('second');
    expect(after.file).not.toBe(before.file);
    expect(readFileSync(before.file!, 'utf8').startsWith('first')).toBe(true);
    expect(readFileSync(after.file!, 'utf8').startsWith('second')).toBe(true);
  });
});
