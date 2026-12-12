import { describe, expect, it } from 'vitest';
import { rewindReport } from '../src/checkpoints';

describe('what /rewind says it did', () => {
  it('lists the files it deleted on their own, even when many files were restored before them', () => {
    const changed = [
      ...Array.from({ length: 40 }, (_, i) => `M\tsrc/file${i}.ts`),
      'A\tsrc/new-module.ts',
      'A\tnotes/plan.md',
      'D\tREADME.md',
    ];
    const r = rewindReport(changed);
    expect(r.summary).toBe('restored 41 files, deleted 2 files made since');
    const text = r.lines.join('\n');
    expect(text).toMatch(/^Deleted \(made since that turn\):/m);
    expect(text).toContain('`src/new-module.ts`');
    expect(text).toContain('`notes/plan.md`');
    expect(text.indexOf('new-module')).toBeLessThan(text.indexOf('file0'));
    expect(text).toContain('…and 26 more restored');
  });

  it('says nothing about deletions when there were none', () => {
    const r = rewindReport(['M\ta.txt']);
    expect(r.summary).toBe('restored 1 file');
    expect(r.lines.join('\n')).not.toContain('Deleted');
  });

  it('says there were no file changes', () => {
    expect(rewindReport([])).toEqual({ summary: 'no file changes', lines: [] });
  });
});
