import { describe, expect, it } from 'vitest';
import type { Block } from '../src/interaction/blocks';
import { changeLabel, editCounts, stepKind, turnChanges } from '../web/src/steps';

type ToolBlock = Extract<Block, { kind: 'tool' }>;
let n = 0;
/** A finished call of `name` on `label`, reporting `summary`. */
const call = (name: string, label: string, summary?: string, over: Partial<ToolBlock> = {}): ToolBlock => {
  n += 1;
  return { id: `k${n}`, kind: 'tool', turnId: 't1', callId: `c${n}`, name, label, state: 'done', summary, ...over };
};

describe("a tool step's kind", () => {
  it('reads, searches, runs and edits by what each of quail’s tools does', () => {
    const kinds = (names: string[]) => names.map(stepKind);
    expect(kinds(['read_file', 'list_dir', 'fetch_url', 'api_docs'])).toEqual(['read', 'read', 'read', 'read']);
    expect(kinds(['grep', 'web_search', 'code_nav'])).toEqual(['search', 'search', 'search']);
    expect(kinds(['run_command', 'check', 'jobs'])).toEqual(['run', 'run', 'run']);
    expect(kinds(['edit_file', 'write_file'])).toEqual(['edit', 'edit']);
  });

  it('is neutral for every other tool: quail’s own that do none of those, and an MCP server’s', () => {
    for (const name of ['memory', 'plan', 'task', 'weather', 'generate_image', 'github__create_issue', '']) {
      expect(stepKind(name), name).toBe('other');
    }
  });
});

describe('the lines an edit reported', () => {
  it('reads the counts edit_file and write_file report, with or without the terminal’s colours', () => {
    expect(editCounts('+12 -3')).toEqual({ added: 12, removed: 3 });
    expect(editCounts('\x1b[32m+12\x1b[39m \x1b[31m-3\x1b[39m')).toEqual({ added: 12, removed: 3 });
    expect(editCounts('+0 -7')).toEqual({ added: 0, removed: 7 });
    // A new file is all added lines.
    expect(editCounts('created, 40 lines')).toEqual({ added: 40, removed: 0 });
  });

  it('reads them before what a failed check after the edit added (src/agent/feedback.ts)', () => {
    expect(editCounts('+12 -3 · 1 error')).toEqual({ added: 12, removed: 3 });
    expect(editCounts('\x1b[32m+2\x1b[39m \x1b[31m-1\x1b[39m · 3 errors')).toEqual({ added: 2, removed: 1 });
    expect(editCounts('created, 40 lines · check failed')).toEqual({ added: 40, removed: 0 });
  });

  it('knows none from a call reopened from a save, or a summary that says something else', () => {
    // A resumed conversation replays every call as "earlier": what the tool reported is not kept.
    for (const summary of [undefined, 'earlier', 'already applied', 'done · 1 error', '+12', '12 -3']) {
      expect(editCounts(summary), String(summary)).toBeUndefined();
    }
  });
});

describe('the files a turn changed', () => {
  it('lists each file its edits and writes changed, once, in the order first changed, with the lines summed', () => {
    const files = turnChanges([
      call('edit_file', 'src/parser.ts', '+10 -2'),
      call('read_file', 'src/lexer.ts', '84 lines'),
      call('write_file', 'test/parser.test.ts', 'created, 30 lines'),
      call('edit_file', 'src/parser.ts (2 edits)', '+2 -1'),
    ]);
    expect(files.map((f) => [f.path, f.name, f.counts])).toEqual([
      ['src/parser.ts', 'parser.ts', { added: 12, removed: 3 }],
      ['test/parser.test.ts', 'parser.test.ts', { added: 30, removed: 0 }],
    ]);
    // The test file is new this turn; the parser was there before it.
    expect(files.map((f) => f.created)).toEqual([undefined, true]);
  });

  it('marks a file created only when the write that created it was its first change of the turn', () => {
    const [rewritten] = turnChanges([
      call('edit_file', 'src/a.ts', '+1 -1'),
      call('write_file', 'src/a.ts', 'created, 3 lines'),
    ]);
    expect(rewritten.created).toBeUndefined();
    const [made] = turnChanges([
      call('write_file', 'src/a.ts', 'created, 3 lines · check failed', { state: 'warning' }),
      call('edit_file', 'src/a.ts', '+1 -1'),
    ]);
    expect(made).toMatchObject({ created: true, counts: { added: 4, removed: 1 } });
  });

  it('leaves out a call that changed nothing: one that failed, was declined or is still running', () => {
    const files = turnChanges([
      call('edit_file', 'src/a.ts', 'no match', { state: 'error' }),
      call('edit_file', 'src/b.ts', 'declined', { state: 'error' }),
      call('write_file', 'src/c.ts', undefined, { state: 'running' }),
      // An edit that left a failed check was still made.
      call('edit_file', 'src/d.ts', '+1 -1', { state: 'warning' }),
    ]);
    expect(files.map((f) => f.path)).toEqual(['src/d.ts']);
  });

  it('leaves out an edit sent again that was already in the file, which a local model does', () => {
    // src/tools/edit.ts answers it "already applied" and changes nothing.
    expect(turnChanges([call('edit_file', 'src/a.ts', 'already applied')])).toEqual([]);
    const [file] = turnChanges([
      call('edit_file', 'src/a.ts', '+4 -1'),
      call('edit_file', 'src/a.ts', 'already applied'),
    ]);
    expect(file.counts).toEqual({ added: 4, removed: 1 });
  });

  it('names a file by as much of its path as tells it from another changed file of the same name', () => {
    const files = turnChanges([
      call('edit_file', 'web/src/index.ts', '+1 -0'),
      call('edit_file', 'src/index.ts', '+1 -0'),
      call('edit_file', 'src/parser.ts', '+1 -0'),
      call('edit_file', 'test/parser.ts', '+1 -0'),
      call('edit_file', 'README.md', '+1 -0'),
    ]);
    expect(files.map((f) => f.name)).toEqual([
      'web/src/index.ts',
      'src/index.ts',
      'src/parser.ts',
      'test/parser.ts',
      'README.md',
    ]);
  });

  it('has no counts for a file when any of its calls reported none (a resumed conversation’s)', () => {
    const [file] = turnChanges([call('edit_file', 'src/a.ts', 'earlier'), call('edit_file', 'src/a.ts', '+1 -1')]);
    expect(file.path).toBe('src/a.ts');
    expect(file.counts).toBeUndefined();
  });

  it('names each chip for a screen reader: the file, what changed in words, and what pressing it does', () => {
    expect(changeLabel('parser.ts', { added: 12, removed: 3 })).toBe(
      'parser.ts, 12 lines added, 3 removed, open in Changes',
    );
    expect(changeLabel('a.ts', { added: 1, removed: 0 })).toBe('a.ts, 1 line added, none removed, open in Changes');
    expect(changeLabel('a.ts', { added: 0, removed: 1 })).toBe('a.ts, no lines added, 1 removed, open in Changes');
    expect(changeLabel('a.ts', undefined)).toBe('a.ts, open in Changes');
  });
});
