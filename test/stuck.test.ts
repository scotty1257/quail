import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectPath, StuckWatch, stuckNote } from '../src/agent/stuck';
// The built-in tools register their traits as their modules load; these tests name them only.
import '../src/modes';

const edit = (path: string) => ({ tool: 'edit_file', ok: true, path });
const fail = { tool: 'run_command', ok: false, kind: 'command_failed' as const, command: 'pytest' };
const pass = { tool: 'run_command', ok: true, command: ' pytest ' };
const ran = (command: string, background = false) => ({ tool: 'run_command', ok: true, command, background });
const read = (path: string) => ({ tool: 'read_file', ok: true, path });

/** Feed calls in order; the files of each call that fired, in call order. */
function fires(calls: Parameters<StuckWatch['observe']>[0][]): (string[] | undefined)[] {
  const w = new StuckWatch();
  return calls.map((c) => w.observe(c));
}

describe('StuckWatch', () => {
  it('fires on the second failed run after edits to the same file, naming it', () => {
    expect(fires([edit('lru.py'), fail, edit('lru.py'), fail])).toEqual([undefined, undefined, undefined, ['lru.py']]);
  });

  it('never fires on the first failure', () => {
    expect(fires([edit('a.py'), fail]).every((f) => f === undefined)).toBe(true);
  });

  it("doesn't fire when the second run follows an edit to a different file", () => {
    expect(fires([edit('a.py'), fail, edit('b.py'), fail]).every((f) => f === undefined)).toBe(true);
  });

  it('counts a failing run before any edit as the first failure', () => {
    expect(fires([fail, edit('a.py'), fail, edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
    expect(fires([fail, edit('a.py'), fail]).at(-1)).toBeUndefined();
  });

  it('the failing command passing resets it', () => {
    expect(fires([edit('a.py'), fail, edit('a.py'), pass, edit('a.py'), fail]).every((f) => f === undefined)).toBe(
      true,
    );
  });

  it("an unrelated passing command doesn't reset it", () => {
    expect(fires([edit('a.py'), fail, ran('cat a.py'), edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
    expect(fires([edit('a.py'), fail, ran('git status'), ran('ls'), edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
  });

  it("the failing command started in the background doesn't reset it", () => {
    expect(fires([edit('a.py'), fail, ran('pytest', true), edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
  });

  it("re-reading the file doesn't reset it", () => {
    expect(fires([edit('a.py'), fail, read('a.py'), edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
  });

  it('a rerun without edits keeps the earlier edits in view', () => {
    expect(fires([edit('a.py'), fail, fail, edit('a.py'), fail]).at(-1)).toEqual(['a.py']);
  });

  it('fires at most once', () => {
    const f = fires([edit('a.py'), fail, edit('a.py'), fail, edit('a.py'), fail]);
    expect(f.filter(Boolean)).toHaveLength(1);
  });

  it('names every file edited before both failures', () => {
    expect(fires([edit('a.py'), edit('b.py'), fail, edit('b.py'), edit('a.py'), edit('c.py'), fail]).at(-1)).toEqual([
      'a.py',
      'b.py',
    ]);
  });

  it('ignores failed edits and commands that timed out', () => {
    expect(
      fires([edit('a.py'), fail, { tool: 'edit_file', ok: false, kind: 'no_match', path: 'a.py' }, fail]).at(-1),
    ).toBeUndefined();
    expect(fires([edit('a.py'), fail, edit('a.py'), { tool: 'run_command', ok: false, kind: 'timeout' }]).at(-1)).toBe(
      undefined,
    );
  });
});

describe('stuckNote', () => {
  it('names the files and asks for the cause before another edit', () => {
    const note = stuckNote(['a.py', 'b.py']);
    expect(note).toMatch(/^\[quail\] The command failed again after you edited a\.py and b\.py\./);
    expect(note).toContain('find what failed in the output above (the error or failing check), re-read a.py and b.py');
  });
});

describe('projectPath', () => {
  it('names a file in the project relative to it, however it was given', () => {
    expect(projectPath('/p', 'a.py')).toBe('a.py');
    expect(projectPath('/p', './src/../a.py')).toBe('a.py');
    expect(projectPath('/p', '/p/a.py')).toBe('a.py');
  });

  it('names a file outside the project by its absolute path, expanding ~', () => {
    expect(projectPath('/p', '~/x.py')).toBe(join(homedir(), 'x.py'));
    expect(projectPath('/p', '/elsewhere/x.py')).toBe('/elsewhere/x.py');
    expect(projectPath('/p', '../x.py')).toBe('/x.py');
  });

  it('gives nothing for a missing path', () => {
    expect(projectPath('/p', undefined)).toBeUndefined();
  });
});
