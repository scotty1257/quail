import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { editFeedback } from '../src/agent/feedback';
import { DEFAULTS } from '../src/config';

/** An [lsp] override that "starts" a server which exits at once, the way a server that can't initialise does. */
const broken = { ts: `${process.execPath} -e process.exit(3)` };

const edit = (cwd: string, path: string) =>
  editFeedback(
    { output: 'edited', summary: 'done' },
    {
      config: { ...DEFAULTS, lsp: broken },
      cwd,
      mode: 'code',
      checks: { ...DEFAULTS.checks, afterEdit: '', lspDiagnostics: true },
      path,
      signal: new AbortController().signal,
      sandbox: false,
    },
  );

const folder = () => {
  const dir = mkdtempSync(join(tmpdir(), 'quail-feedback-'));
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  writeFileSync(join(dir, 'b.ts'), 'export const b = 2;\n');
  writeFileSync(join(dir, 'notes.xyz'), 'x\n');
  return dir;
};

describe('a language server that fails to start after an edit', () => {
  it('tells the user once per folder, and not the model', async () => {
    const dir = folder();
    const first = await edit(dir, 'a.ts');
    expect(first.notice).toMatch(/checks after edits are off/i);
    expect(first.notice).toContain('[lsp] typescript');
    expect(first.result.output).toBe('edited');

    expect((await edit(dir, 'b.ts')).notice).toBeUndefined();
    expect((await edit(folder(), 'a.ts')).notice).toMatch(/checks after edits are off/i);
  });

  it('stays quiet for a file no language server is known for', async () => {
    const r = await edit(folder(), 'notes.xyz');
    expect(r.notice).toBeUndefined();
    expect(r.result.output).toBe('edited');
  });
});
