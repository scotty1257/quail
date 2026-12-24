import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { editFeedback } from '../src/agent/feedback';
import { DEFAULTS } from '../src/config';
import { stopLspIn } from '../src/lsp';
import { LspClient } from '../src/lsp/client';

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

  // The timers this edit starts are watched themselves. Counting the process's timers let one of vitest's own that
  // ended meanwhile hide the one left running.
  it('leaves no time limit running, which would hold quail -p open after its answer', async () => {
    const started = vi.spyOn(globalThis, 'setTimeout');
    onTestFinished(() => started.mockRestore());
    await edit(folder(), 'a.ts');
    const waits = started.mock.results.flatMap((r, i) => (started.mock.calls[i][1] === 8000 ? [r.value] : []));
    expect(waits).toHaveLength(1);
    expect(waits.filter((timer: NodeJS.Timeout) => timer.hasRef())).toEqual([]);
  });

  it('stays quiet for a file no language server is known for', async () => {
    const r = await edit(folder(), 'notes.xyz');
    expect(r.notice).toBeUndefined();
    expect(r.result.output).toBe('edited');
  });
});

const fakeDiags = fileURLToPath(new URL('./fixtures/fake-lsp-diags.mjs', import.meta.url));

/** A folder with a.ts whose TypeScript server (a fake) reports `diags` after every edit. */
function reporting(diags: { code: number; message: string }[], config?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'quail-feedback-'));
  writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
  if (config) writeFileSync(join(dir, config), '{}');
  const file = join(dir, 'diags.json');
  const range = { start: { line: 2, character: 4 }, end: { line: 2, character: 9 } };
  writeFileSync(file, JSON.stringify(diags.map((d) => ({ ...d, range, severity: 1, source: 'ts' }))));
  return { dir, lsp: { ts: `${process.execPath} ${fakeDiags} ${file}` } };
}

const editWith = (dir: string, lsp: Record<string, string>) =>
  editFeedback(
    { output: 'edited', summary: 'done' },
    {
      config: { ...DEFAULTS, lsp },
      cwd: dir,
      mode: 'code',
      checks: { ...DEFAULTS.checks, afterEdit: '', lspDiagnostics: true },
      path: 'a.ts',
      signal: new AbortController().signal,
      sandbox: false,
    },
  );

describe('TypeScript errors after an edit', () => {
  const mixed = [
    { code: 18048, message: "'req.user' is possibly 'undefined'." },
    { code: 2304, message: "Cannot find name 'ConflictError'." },
  ];
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) stopLspIn(d);
  });

  it('shows only high-confidence errors in a folder without a tsconfig.json or jsconfig.json', async () => {
    const { dir, lsp } = reporting(mixed);
    dirs.push(dir);
    const r = await editWith(dir, lsp);
    expect(r.result.output).toContain("Cannot find name 'ConflictError'");
    expect(r.result.output).not.toContain('possibly');
    expect(r.result.summary).toBe('done · 1 error');
  });

  it('marks the result a warning, not an error: the edit was made, the model was told to fix what broke', async () => {
    const { dir, lsp } = reporting(mixed);
    dirs.push(dir);
    const r = await editWith(dir, lsp);
    expect(r.result.warning).toBe(true);
    expect(r.result.isError).toBeUndefined();
  });

  it('leaves the result alone when every error was noise', async () => {
    const { dir, lsp } = reporting([mixed[0]]);
    dirs.push(dir);
    const r = await editWith(dir, lsp);
    expect(r.result.output).toBe('edited');
    expect(r.result.summary).toBe('done');
    expect(r.result).not.toHaveProperty('warning');
  });

  it('shows every error when the project has its own tsconfig.json or jsconfig.json', async () => {
    for (const config of ['tsconfig.json', 'jsconfig.json']) {
      const { dir, lsp } = reporting(mixed, config);
      dirs.push(dir);
      const r = await editWith(dir, lsp);
      expect(r.result.output).toContain('possibly');
      expect(r.result.summary).toBe('done · 2 errors');
    }
  });
});

describe('the automatic check after an edit (checks.afterEdit)', () => {
  const checked = (afterEdit: string) =>
    editFeedback(
      { output: 'edited', summary: 'done' },
      {
        config: DEFAULTS,
        cwd: mkdtempSync(join(tmpdir(), 'quail-feedback-')),
        mode: 'code',
        checks: { ...DEFAULTS.checks, afterEdit, lspDiagnostics: false },
        path: 'a.ts',
        signal: new AbortController().signal,
        sandbox: false,
      },
    );

  it('marks the result a warning when the check fails: the edit stands, and the model is told to fix it', async () => {
    const r = await checked('echo type error >&2; exit 1');
    expect(r.result.output).toMatch(/automatic check[\s\S]*type error/);
    expect(r.result.summary).toBe('done · check failed');
    expect(r.result.warning).toBe(true);
    expect(r.result.isError).toBeUndefined();
  });

  it('leaves a clean edit unmarked', async () => {
    const r = await checked('true');
    expect(r.result).toEqual({ output: 'edited', summary: 'done' });
  });
});

describe('a language server that has not reported on the edit yet', () => {
  const publishing = fileURLToPath(new URL('./fixtures/fake-lsp-publish.mjs', import.meta.url));
  const dirs: string[] = [];
  afterEach(() => {
    vi.restoreAllMocks();
    for (const d of dirs.splice(0)) stopLspIn(d);
  });

  it('shows no compiler errors from before the edit when the server stays quiet about the fixed file', async () => {
    const dir = folder();
    dirs.push(dir);
    const lsp = { ts: `${process.execPath} ${publishing} quiet` };
    const broken = join(dir, 'a.ts');
    writeFileSync(broken, 'const BAD = 1;\n');
    expect((await editWith(dir, lsp)).result.output).toContain('error in v');
    writeFileSync(broken, 'const GOOD = 1;\n');
    const r = await editWith(dir, lsp);
    expect(r.result.output).toBe('edited');
    expect(r.result.summary).toBe('done');
  }, 15000);

  it('adds nothing when the diagnostics are not checked', async () => {
    const dir = folder();
    dirs.push(dir);
    vi.spyOn(LspClient.prototype, 'diagnostics').mockResolvedValue(undefined);
    const r = await editWith(dir, { ts: `${process.execPath} ${publishing} mute` });
    expect(r.result.output).toBe('edited');
    expect(r.notice).toBeUndefined();
  });
});
