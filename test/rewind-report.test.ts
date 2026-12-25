import { lexer, type Token } from 'marked';
import { describe, expect, it } from 'vitest';
import { RestoreError, rewindReport, type Untouched, untouchedLines } from '../src/git/checkpoints';

const NONE: Untouched = { nested: [], former: [], lost: [], leftOut: [], older: [], tooBig: [] };

/** The report as the terminal and the page parse it: each block's kind, and a list's items. */
function blocks(lines: string[]): unknown[] {
  const shape = (t: Token) =>
    t.type === 'list'
      ? { list: (t as { items: { text: string }[] }).items.map((item) => item.text) }
      : { [t.type]: t.raw.trim() };
  return lexer(lines.join('\n'))
    .filter((t) => t.type !== 'space')
    .map(shape);
}

/** The text of every code span in the report, as a markdown parser reads them. */
function codeSpans(lines: string[]): string[] {
  const found: string[] = [];
  const walk = (tokens: Token[]) => {
    for (const t of tokens) {
      if (t.type === 'codespan') found.push((t as { text: string }).text);
      const inner = (t as { tokens?: Token[]; items?: Token[] }).tokens ?? (t as { items?: Token[] }).items;
      if (inner) walk(inner);
    }
  };
  walk(lexer(lines.join('\n')));
  return found;
}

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

  // The report is rendered as markdown. Line after line with nothing between, "Restored:" became part of the last
  // deleted file's bullet, and the sentence about a nested repository part of the last restored one's.
  it('keeps each heading, list and sentence a block of its own', () => {
    const r = rewindReport(['A\tmade.txt', 'M\ta.txt'], { ...NONE, nested: ['app'], former: ['old'] });
    expect(blocks(r.lines)).toEqual([
      { paragraph: 'Deleted (made since that turn):' },
      { list: ['`made.txt`'] },
      { paragraph: 'Restored:' },
      { list: ['`a.txt`'] },
      { paragraph: '/rewind left `app/` as it is: it is a git repository of its own.' },
      {
        paragraph:
          '/rewind kept the files in `old/` as they are: it was a git repository of its own at that checkpoint, so the checkpoint holds none of its files.',
      },
    ]);
  });

  it('keeps the count of further restored files in the list', () => {
    const r = rewindReport(Array.from({ length: 17 }, (_, i) => `M\tf${i}`));
    const [heading, list] = blocks(r.lines) as [unknown, { list: string[] }];
    expect(heading).toEqual({ paragraph: 'Restored:' });
    expect(list.list).toHaveLength(16);
    expect(list.list.at(-1)).toBe('…and 2 more restored');
  });
});

// A file name is whatever its maker typed. One with a backtick closed the code span early; one with an escape
// sequence or a line break reached the terminal as it was.
describe('file names in what /rewind says', () => {
  const TICK = 'back`tick``s.txt';
  const NASTY = 'x\x1b]0;TITLE\x07y\nz';
  const UNSAFE = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/;

  it('a backtick in a name stays inside its code span', () => {
    const r = rewindReport([`A\t${TICK}`, 'M\t`lead', 'M\ttrail`'], { ...NONE, older: [TICK], former: ['a`b'] });
    expect(codeSpans(r.lines)).toEqual([TICK, '`lead', 'trail`', 'a`b/', TICK]);
  });

  it('escape sequences and line breaks are taken out of every name', () => {
    const everywhere: Untouched = {
      nested: [NASTY],
      former: [NASTY],
      lost: [NASTY],
      leftOut: [NASTY],
      older: [NASTY],
      tooBig: [NASTY],
    };
    const r = rewindReport([`A\t${NASTY}`, `M\t${NASTY}`], everywhere);
    expect(r.lines.join('\n')).not.toMatch(UNSAFE);
    expect(new Set(codeSpans(r.lines))).toEqual(new Set(['xy z', 'xy z/']));
    expect(untouchedLines(everywhere, '/retry').join('\n')).not.toMatch(UNSAFE);
  });

  it('a right-to-left override in a name does not reach the terminal', () => {
    const r = rewindReport(['A\tevil\u202Etxt.sh'], { ...NONE, leftOut: ['note\u2066s\u2069.md'] });
    expect(r.lines.join('\n')).not.toMatch(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/);
    expect(codeSpans(r.lines)).toEqual(expect.arrayContaining(['eviltxt.sh', 'notes.md']));
  });

  it('a rewind that stopped names each on one line, as it is written', () => {
    const err = new RestoreError(`git could not write ${NASTY}`, [NASTY], [NASTY, '❤️ b.txt'], 'abc123', '/shadow.git');
    expect(err.message).not.toMatch(UNSAFE);
    const shown = 'x\\u001b]0;TITLE\\u0007y\\nz';
    expect(err.message).toContain(`Rewind stopped partway (git could not write ${shown}).`);
    expect(err.message).toContain(`Restored: ${shown}. Not restored: ${shown}, ❤️ b.txt.`);
  });
});
