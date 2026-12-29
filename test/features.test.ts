import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { MOMENT_HANDLERS, momentArg, momentFrom, parseWhen } from '../src/apple';
import { extractImages, stripContext, toMarkdown } from '../src/attachments';
import { expandCommand, loadCommands } from '../src/custom/commands';
import { codeMap, symbolsOf } from '../src/repo/codemap';
import { sandboxProfile } from '../src/sandbox';
import { trustProject } from '../src/settings';

describe('codemap', () => {
  it('extracts TypeScript symbols', () => {
    const src =
      'export function foo() {}\nexport class Bar {\n  baz(x: number): void {}\n}\nexport type Id = string;\nconst internal = 1;\n';
    expect(symbolsOf('a.ts', src)).toEqual(['foo', 'Bar', '.baz', 'Id']);
  });
  it('extracts Python symbols and skips comments', () => {
    expect(
      symbolsOf('a.py', '# def nope():\ndef run():\n    pass\nclass Thing:\n    def go(self):\n        pass\n'),
    ).toEqual(['run', 'Thing', '.go']);
  });
  it('respects the budget', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-'));
    const files = Array.from({ length: 50 }, (_, i) => `f${i}.ts`);
    for (const f of files) writeFileSync(join(dir, f), 'export function aVeryLongFunctionNameForBudgetTesting() {}\n');
    const map = codeMap(dir, files, 500);
    expect(map.length).toBeLessThan(600);
    expect(map).toMatch(/more files not shown/);
  });
});

describe('attachments', () => {
  it('finds image paths, including escaped spaces', () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-'));
    writeFileSync(join(dir, 'My Shot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    const r = extractImages(`what is this ${join(dir, 'My\\ Shot.png')} ?`, dir, { allow: [], ask: [], deny: [] });
    expect(r.images).toHaveLength(1);
    expect(r.text).toBe('what is this [image: My Shot.png] ?');
  });
  it('ignores missing files', () => {
    expect(extractImages('see nope.png', '/tmp', { allow: [], ask: [], deny: [] }).images).toHaveLength(0);
  });
  it('attaches an image whose path is followed by punctuation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-'));
    writeFileSync(join(dir, 'shot.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
    expect(extractImages('see shot.png.', dir, { allow: [], ask: [], deny: [] }).names).toEqual(['shot.png']);
    expect(extractImages('look at shot.png, then', dir, { allow: [], ask: [], deny: [] }).names).toEqual(['shot.png']);
    expect(extractImages('see @shot.png.', dir, { allow: [], ask: [], deny: [] }).names).toEqual(['shot.png']);
  });
  it('does not treat notes.png.txt as an image', () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-'));
    writeFileSync(join(dir, 'notes.png.txt'), 'text');
    expect(extractImages('see notes.png.txt', dir, { allow: [], ask: [], deny: [] }).images).toHaveLength(0);
  });
  it('strips injected web context', () => {
    expect(stripContext('<web_results query="x">\nstuff\n</web_results>\nUse these sources.\n\nreal question')).toBe(
      'real question',
    );
  });
  it('exports markdown', () => {
    const md = toMarkdown('T', 'm', [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]);
    expect(md).toContain('## You\n\nhi');
    expect(md).toContain('## quail\n\nhello');
  });
});

describe('custom commands', () => {
  it('loads project commands with frontmatter and expands arguments and shell', async () => {
    vi.stubEnv('QUAIL_DATA_DIR', mkdtempSync(join(tmpdir(), 'cmd-data-')));
    const dir = mkdtempSync(join(tmpdir(), 'cmd-'));
    mkdirSync(join(dir, '.quail', 'commands'), { recursive: true });
    writeFileSync(
      join(dir, '.quail', 'commands', 'Review.md'),
      '---\ndescription: Review it\nthink: true\n---\nReview $ARGUMENTS\n!`echo from-shell`\n',
    );
    const [c] = loadCommands(dir).filter((x) => x.source === 'project');
    expect(c).toMatchObject({ name: '/review', description: 'Review it', think: true });
    trustProject(dir); // a project command's shell only runs in a trusted project
    const body = (await expandCommand(c, 'the diff', dir)).text;
    expect(body).toContain('Review the diff');
    expect(body).toContain('from-shell');
  });
});

describe('apple helpers', () => {
  it('parses dates', () => {
    const d = parseWhen('2026-11-20 17:30')!;
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2026, 10, 20, 17, 30]);
    expect(parseWhen('2026-11-20')!.getHours()).toBe(9);
    expect(parseWhen('tomorrow')).toBeUndefined();
  });
  it('gives AppleScript a date as numbers, in no language', () => {
    const at = new Date(2026, 0, 31, 8, 15);
    expect(momentArg(at)).toBe(`2026,1,31,${8 * 3600 + 15 * 60}`);
    expect(momentFrom(momentArg(at))).toEqual(at);
    // Day 1 before the month is set: from the 31st, "month 2" would be March.
    expect(MOMENT_HANDLERS).toMatch(/set day of d to 1\n(.*\n)*.*set month of d(.*\n)*.*set day of d to \(item 3/);
  });
});

describe('sandbox profile', () => {
  it('denies writes by default and allows the project', () => {
    const p = sandboxProfile('/tmp/project');
    expect(p).toContain('(deny file-write*)');
    expect(p).toMatch(/\(subpath "\/private\/tmp\/project"\)|\(subpath "\/tmp\/project"\)/);
  });
});

describe('stripContext leading blocks', () => {
  it('removes the chat <context> block and blocks in any order', () => {
    expect(stripContext('<context>\nCurrent time: now\n- memory\n</context>\n\nname a fruit')).toBe('name a fruit');
    expect(
      stripContext(
        '<context>\nt\n</context>\n\n<web_results query="q">\nr\n</web_results>\nUse these sources.\n\nwhat is x',
      ),
    ).toBe('what is x');
    expect(stripContext('<git_status>\nM a\n</git_status>\n\n<api_reference>\ndocs\n</api_reference>\n\nfix it')).toBe(
      'fix it',
    );
  });

  it('shows a ! run as its command when the compaction summary rides on it', () => {
    const shell = '<user_shell command="ls -a" exit="0">\na.txt\n</user_shell>';
    expect(stripContext(withSummary('Task: list the files', shell))).toBe('! ls -a');
  });
});

describe('searchableText', () => {
  const shell = '<user_shell command="ls -a" exit="0">\na.txt\n</user_shell>';

  it('skips the blocks stripContext skips', () => {
    const message = [
      '<context>\nt\n</context>\n\n<git_status>\nM a\n</git_status>\n\nfix it',
      '<attached_files>\n<file path="a">x</file>\n</attached_files>',
      '<reminder>\nr\n</reminder>',
    ].join('\n\n');
    expect(searchableText(message)).toBe('fix it');
    expect(stripContext(message)).toBe('fix it');
  });

  it('keeps the text of a compaction summary, without its tags, in front of what was typed', () => {
    const message = withSummary('Task: name fruit', '<context>\nt\n</context>\n\nname a fruit');
    expect(searchableText(message)).toBe('Task: name fruit\n\nname a fruit');
    expect(stripContext(message)).toBe('name a fruit');
  });

  it('keeps a ! run’s command and its output, without the tags, and a summary riding on it', () => {
    expect(searchableText(shell)).toBe('! ls -a\n\na.txt');
    expect(searchableText(withSummary('Task: list the files', shell))).toBe('Task: list the files\n\n! ls -a\n\na.txt');
    expect(stripContext(shell)).toBe('! ls -a');
  });

  it('skips an <api_reference> quail appended to an automatic check, with a reminder after it', () => {
    const check = '[automatic check] `npm test` failed: no member named useStat';
    const message = `${check}\n\n<api_reference>\nuseState, useEffect\n</api_reference>\n\n<reminder>\nr\n</reminder>`;
    expect(searchableText(message)).toBe(check);
  });
});

describe('searchableToolText', () => {
  it('skips the reminder and the <api_reference> quail appended to a tool’s result', () => {
    expect(searchableToolText('a.txt\nb.txt\n\n<reminder>\nPLAN MODE (read-only)\n</reminder>')).toBe('a.txt\nb.txt');
    expect(
      searchableToolText('wrote a.ts\n\nerror: no member useStat\n\n<api_reference>\nuseState\n</api_reference>'),
    ).toBe('wrote a.ts\n\nerror: no member useStat');
    expect(searchableToolText('const a = "<reminder>";')).toBe('const a = "<reminder>";');
    // Output that has a reminder of its own, from a saved conversation, is shown and found to its end.
    const printed = 'said\n\n<reminder>\nPLAN MODE\n</reminder>\nand more';
    const reminded = `${printed}\n\n<reminder>\nr\n</reminder>`;
    expect(searchableToolText(reminded)).toBe(printed);
    expect(stripContext(reminded)).toBe(printed);
    expect(searchableToolText(`${printed}\n</reminder>`)).toBe(`${printed}\n</reminder>`);
    // A step asked again with another reminder leaves two of quail's in one message.
    expect(searchableToolText(`${reminded}\n\n<reminder>\ns\n</reminder>`)).toBe(printed);
    const shell = '<user_shell command="cat a.md" note="n">\n';
    expect(searchableText(`${shell}${printed}\n</user_shell>\n\n<reminder>\nr\n</reminder>`)).toContain('and more');
  });

  it('skips the line that tells the model a list is on a card, with a reminder after it too', () => {
    const list = `#1 Order seed\n${LIST_CARD_LINE}`;
    expect(searchableToolText(list)).toBe('#1 Order seed');
    expect(searchableToolText(`${list}\n\n<reminder>\nr\n</reminder>`)).toBe('#1 Order seed');
    // Only as the line quail closes a list with: a file that quotes it is matched as it is.
    expect(searchableToolText(`${LIST_CARD_LINE}\nmore`)).toBe(`${LIST_CARD_LINE}\nmore`);
  });
});

describe('stripping a stored message', () => {
  /** stripContext as it was written with regular expressions, which took seconds on the crafted messages below. */
  const regexStrip = (content: string): string => {
    const shell = content.replace(LEADING_SUMMARY, '').match(/^<user_shell command=("(?:[^"\\]|\\.)*")/);
    if (shell) {
      try {
        return `! ${JSON.parse(shell[1])}`;
      } catch {}
    }
    let out = content
      .replace(/(?:\n\n<reminder>(?:(?!\n\n<reminder>|<\/reminder>)[\s\S])*<\/reminder>)+$/, '')
      .replace(/\n\n<attached_files>[\s\S]*<\/attached_files>$/, '');
    for (let prev = ''; prev !== out; ) {
      prev = out;
      out = out
        .replace(LEADING_SUMMARY, '')
        .replace(/^<context>[\s\S]*?<\/context>\n\n/, '')
        .replace(/^<web_results[\s\S]*?<\/web_results>\n[^\n]*\n\n/, '')
        .replace(/^<git_status>[\s\S]*?<\/git_status>\n\n/, '')
        .replace(/^<api_reference>[\s\S]*?<\/api_reference>\n\n/, '')
        .replace(/^<hook_context>[\s\S]*?<\/hook_context>\n\n/, '');
    }
    return out;
  };

  it('shows every message as the regular expressions did', () => {
    const pieces = [
      '\n\n<reminder>',
      '</reminder>',
      '\n\n<attached_files>',
      '</attached_files>',
      '<context>\n',
      '</context>\n\n',
      'x',
      '\n',
    ];
    // Every message of up to five pieces: 37,448 of them.
    const messages: string[] = [];
    let level = [''];
    for (let length = 1; length <= 5; length++) {
      level = level.flatMap((start) => pieces.map((piece) => start + piece));
      messages.push(...level);
    }
    expect(messages.filter((m) => stripContext(m) !== regexStrip(m))).toEqual([]);
  });

  it('takes well under 100 ms for a 1 MB message holding many openings of an appended block and no closing tag', () => {
    const crafted = ['reminder', 'attached_files', 'api_reference'].map((tag) => {
      const open = `\n\n<${tag}>`;
      return `typed${open.repeat(1_000_000 / open.length)}tail`;
    });
    for (const message of crafted) {
      for (const strip of [stripContext, searchableText, searchableToolText]) {
        const start = performance.now();
        expect(strip(message).startsWith('typed')).toBe(true);
        expect(performance.now() - start).toBeLessThan(100);
      }
    }
  });
});

import { withSummary } from '../src/agent/compaction';
import { kindOf } from '../src/agent/kind';
import { LEADING_SUMMARY, LIST_CARD_LINE, searchableText, searchableToolText } from '../src/interaction/strip';

/** A user message as an older save holds it: no kind. */
const unkinded = (content: string) => kindOf({ role: 'user', content });

describe('kindOf on a message saved before kinds were stored', () => {
  it('tells quail-added messages and ! runs from typed ones by their tags', () => {
    expect(unkinded('[plan approved, auto mode on] Implement the plan now')).toBe('harness');
    expect(unkinded('[automatic check] `npm test` failed')).toBe('harness');
    expect(unkinded('[Stop hook] Before finishing: x')).toBe('harness');
    expect(unkinded('[try it] You changed UI files.')).toBe('harness');
    expect(unkinded('<user_shell command="ls" exit="0">\na\n</user_shell>')).toBe('shell');
    expect(unkinded('[1, 2, 3] — sort this')).toBe('owner');
    expect(unkinded('[finish checklist] 1, 2')).toBe('owner');
    expect(unkinded('[continue the list] 1, 2')).toBe('owner');
    expect(unkinded('fix the parser')).toBe('owner');
  });
  it('still recognises a harness message kept first after a compaction', () => {
    const kinds = [
      '[automatic check] `npm test` failed (exit 1).',
      '[continue] Do that step now.',
      '[finish check] Check your work.',
      '[Stop hook] write a summary',
      '[plan feedback] add tests',
      '[plan approved with auto mode] go',
    ];
    for (const m of kinds) expect(unkinded(withSummary('earlier turns', m))).toBe('harness');
    expect(unkinded(withSummary('earlier turns', '<user_shell command="ls" exit="0">\n</user_shell>'))).toBe('shell');
  });
  it('does not take a typed message after a compaction for a harness one', () => {
    expect(unkinded(withSummary('earlier turns', 'please fix the login bug'))).toBe('owner');
    expect(unkinded('please fix it\n[automatic check] failed')).toBe('owner');
  });
  it('reads a stored kind over the text, and gives no kind outside the user role', () => {
    expect(kindOf({ role: 'user', content: 'run the checks', kind: 'harness' })).toBe('harness');
    expect(kindOf({ role: 'user', content: '[Stop hook] my own words', kind: 'owner' })).toBe('owner');
    expect(kindOf({ role: 'user', content: '[Stop hook] x', kind: 'nonsense' })).toBe('harness');
    expect(kindOf({ role: 'assistant', content: 'hi', kind: 'owner' })).toBeUndefined();
  });
  it('keeps them out of exports as your words', () => {
    const md = toMarkdown('t', 'm', [
      { role: 'user', content: 'fix it' },
      { role: 'user', content: '[automatic check] `npm test` failed (exit 1).\nlog' },
    ]);
    expect(md).toContain('## You\n\nfix it');
    expect(md).toContain('> ⚙ [automatic check] `npm test` failed (exit 1).');
    expect(md.match(/## You/g)).toHaveLength(1);
  });
});
