import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { appleDate, parseWhen } from '../src/apple';
import { extractImages, stripContext, toMarkdown } from '../src/attachments';
import { codeMap, symbolsOf } from '../src/codemap';
import { expandCommand, loadCommands } from '../src/commands';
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
    writeFileSync(join(dir, 'My Shot.png'), Buffer.from([0x89, 0x50]));
    const r = extractImages(`what is this ${join(dir, 'My\\ Shot.png')} ?`, dir);
    expect(r.images).toHaveLength(1);
    expect(r.text).toBe('what is this [image: My Shot.png] ?');
  });
  it('ignores missing files', () => {
    expect(extractImages('see nope.png', '/tmp').images).toHaveLength(0);
  });
  it('attaches an image whose path is followed by punctuation', () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-'));
    writeFileSync(join(dir, 'shot.png'), Buffer.from([0x89, 0x50]));
    expect(extractImages('see shot.png.', dir).names).toEqual(['shot.png']);
    expect(extractImages('look at shot.png, then', dir).names).toEqual(['shot.png']);
    expect(extractImages('see @shot.png.', dir).names).toEqual(['shot.png']);
  });
  it('does not treat notes.png.txt as an image', () => {
    const dir = mkdtempSync(join(tmpdir(), 'img-'));
    writeFileSync(join(dir, 'notes.png.txt'), 'text');
    expect(extractImages('see notes.png.txt', dir).images).toHaveLength(0);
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
  it('builds locale-independent AppleScript dates', () => {
    const s = appleDate(new Date(2026, 0, 31, 8, 15));
    expect(s).toContain('set day of d to 1'); // avoids month-overflow when changing month
    expect(s).toContain('set month of d to 1');
    expect(s).toContain('set day of d to 31');
    expect(s).toContain(`set time of d to ${8 * 3600 + 15 * 60}`);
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

import { withSummary } from '../src/agent/compaction';
import { isHarnessMessage } from '../src/attachments';

describe('isHarnessMessage', () => {
  it('tells quail-added messages from typed ones', () => {
    expect(isHarnessMessage('[plan approved, auto mode on] Implement the plan now')).toBe(true);
    expect(isHarnessMessage('[automatic check] `npm test` failed')).toBe(true);
    expect(isHarnessMessage('[Stop hook] Before finishing: x')).toBe(true);
    expect(isHarnessMessage('[1, 2, 3] — sort this')).toBe(false);
    expect(isHarnessMessage('fix the parser')).toBe(false);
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
    for (const m of kinds) expect(isHarnessMessage(withSummary('earlier turns', m))).toBe(true);
  });
  it('does not take a typed message after a compaction for a harness one', () => {
    expect(isHarnessMessage(withSummary('earlier turns', 'please fix the login bug'))).toBe(false);
    expect(isHarnessMessage('please fix it\n[automatic check] failed')).toBe(false);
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
