import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULTS } from '../src/config';

// The in-place fallback runs when the folder won't take a temp file. Here the temp file is refused and the in-place
// write fails partway (a full disk), which a real folder can't be made to do on demand.
const failures = vi.hoisted(() => ({ inPlace: 0 }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const denied = () => Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
  return {
    ...real,
    open: (async (path: string, ...rest: never[]) => {
      if (String(path).endsWith('.quail-tmp')) throw denied();
      return real.open(path, ...rest);
    }) as typeof real.open,
    writeFile: (async (path: string, data: Buffer) => {
      if (failures.inPlace > 0) {
        failures.inPlace--;
        await real.writeFile(path, data.subarray(0, 3)); // half written, then the disk fills up
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      }
      return real.writeFile(path, data);
    }) as typeof real.writeFile,
  };
});

const { editFileTool, undoLast } = await import('../src/tools/edit');

const ctx = (cwd: string) => ({ cwd, config: structuredClone(DEFAULTS), signal: new AbortController().signal });
const edit = async (cwd: string, path: string) =>
  (await editFileTool.run({ path, old_string: 'one', new_string: 'two' } as never, ctx(cwd) as never)) as {
    output: string;
    isError?: boolean;
  };

afterEach(() => {
  failures.inPlace = 0;
});

describe('the in-place write when the folder takes no temp file', () => {
  it('puts the old content back when the write fails partway', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'quail-inplace-'));
    writeFileSync(join(proj, 'a.txt'), 'one, and more text\n');
    failures.inPlace = 1;
    const r = await edit(proj, 'a.txt');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/a\.txt.*no space left/);
    expect(readFileSync(join(proj, 'a.txt'), 'utf8')).toBe('one, and more text\n');
  });

  it('says the file may be damaged when putting it back fails too', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'quail-inplace-'));
    writeFileSync(join(proj, 'a.txt'), 'one, and more text\n');
    failures.inPlace = 2;
    const r = await edit(proj, 'a.txt');
    expect(r.isError).toBe(true);
    expect(r.output).toMatch(/a\.txt may be damaged/);
  });

  it('reports a failed /undo instead of throwing, and keeps the change to undo later', async () => {
    const proj = mkdtempSync(join(tmpdir(), 'quail-inplace-'));
    const file = join(proj, 'a.txt');
    writeFileSync(file, 'one\n');
    expect((await edit(proj, 'a.txt')).isError).toBeFalsy();
    failures.inPlace = 1;
    const r = await undoLast();
    expect(r).toMatchObject({ ok: false });
    expect(r && !r.ok && r.reason).toMatch(/no space left/);
    expect(readFileSync(file, 'utf8')).toBe('two\n');
    expect(await undoLast()).toMatchObject({ ok: true });
    expect(readFileSync(file, 'utf8')).toBe('one\n');
  });
});
