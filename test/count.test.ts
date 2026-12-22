import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { changedLines } from '../src/tools/edit';
import { countOf } from '../src/util/count';

describe('countOf', () => {
  it('says one of a thing in the singular and any other number in the plural', () => {
    expect([0, 1, 2].map((n) => countOf(n, 'line'))).toEqual(['0 lines', '1 line', '2 lines']);
    expect([1, 2].map((n) => countOf(n, 'match', 'matches'))).toEqual(['1 match', '2 matches']);
  });
});

describe('a tool summary that counts', () => {
  it('says "1 line" for a file of one line', async () => {
    const { readFileTool } = await import('../src/tools/fs');
    const cwd = mkdtempSync(join(tmpdir(), 'quail-count-'));
    writeFileSync(join(cwd, 'one.txt'), 'only\n');
    const result = await readFileTool.run({ path: 'one.txt' }, { cwd } as never);
    expect(typeof result === 'string' ? '' : result.summary).toMatch(/^1 line\b(?!s)/);
  });
});

describe('the lines an edit changed', () => {
  // The summary is coloured for the terminal.
  const plain = stripVTControlCharacters;
  it('leaves out a side with no lines', () => {
    const said = (added: number, removed: number) => plain(changedLines({ added, removed } as never));
    expect(said(4, 0)).toBe('+4');
    expect(said(0, 3)).toBe('-3');
    expect(said(4, 3)).toBe('+4 -3');
    expect(said(0, 0)).toBe('no lines changed');
  });
});
