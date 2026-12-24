import { describe, expect, it } from 'vitest';
import { CARD_MAX_PROBLEMS, readCardDisplay } from '../src/interaction/card';
import { gitLogTable, jsonCard, outputCard, problemsFrom } from '../src/tools/outputshape';

const problem = (line: string) => problemsFrom(line)?.items[0];
const tsc = (n: number) =>
  Array.from({ length: n }, (_, i) => `src/a.ts(${i + 1},5): error TS2345: Argument ${i + 1} is wrong.`).join('\n');

describe('compiler problems', () => {
  it('reads tsc, plain and pretty', () => {
    const want = { file: 'src/a.ts', line: 12, column: 5, severity: 'error', code: 'TS2345', message: 'Bad type.' };
    expect(problem('src/a.ts(12,5): error TS2345: Bad type.')).toEqual(want);
    expect(problem('src/a.ts:12:5 - error TS2345: Bad type.\n\n12 const x = y;\n       ~\n')).toEqual(want);
  });

  it('reads gcc, clang, swiftc and rustc short lines', () => {
    expect(problem('main.c:3:1: warning: unused variable [-Wunused]')).toEqual({
      file: 'main.c',
      line: 3,
      column: 1,
      severity: 'warning',
      message: 'unused variable [-Wunused]',
    });
    expect(problem("main.c:1:10: fatal error: 'x.h' file not found")).toMatchObject({ severity: 'error' });
    expect(problem("/Users/x/My App/V.swift:9:2: error: cannot find 'x' in scope")).toMatchObject({
      file: '/Users/x/My App/V.swift',
      line: 9,
    });
    expect(problem('src/main.rs:12:5: error[E0308]: mismatched types')).toMatchObject({
      code: 'E0308',
      message: 'mismatched types',
    });
  });

  it('ignores notes and every other line', () => {
    const out = ['cc -c main.c', 'main.c:2:1: note: declared here', '1 error generated.'].join('\n');
    expect(problemsFrom(out)).toBeUndefined();
    expect(problemsFrom(`${out}\nmain.c:3:1: error: x`)?.items).toHaveLength(1);
  });

  it('takes no line without a file and a line number for a problem', () => {
    for (const line of [
      'error: could not compile',
      'npm ERR! error: ENOENT',
      'server: error: refused',
      '2026-12-24 10:00:05: error: connection lost',
      '    a.ts:1:2: error: quoted in a commit message',
      '{"log":"a.c:1:2: error: in JSON"}',
      'abc1234 fix a.c:1:2: error: in a commit subject',
    ])
      expect(problemsFrom(line), line).toBeUndefined();
  });

  it('counts the problems past the cap', () => {
    const card = problemsFrom(tsc(CARD_MAX_PROBLEMS + 7));
    expect(card?.items).toHaveLength(CARD_MAX_PROBLEMS);
    expect(card?.more).toBe(7);
    expect(readCardDisplay(card)).toEqual(card);
  });

  it('is found under ANSI colour', () => {
    const out =
      '\u001b[96msrc/a.ts\u001b[0m:\u001b[93m1\u001b[0m:\u001b[93m2\u001b[0m - \u001b[91merror\u001b[0m\u001b[90m TS2304: \u001b[0mNo x.';
    expect(outputCard('tsc', out)).toMatchObject({ kind: 'problems', items: [{ file: 'src/a.ts', code: 'TS2304' }] });
  });
});

const ONELINE = 'c038cbee (HEAD -> main) fix(desktop): shortcuts work\n2e605eaa feat(web): home greets you\n';
const MEDIUM = [
  'commit c038cbee00c038cbee00c038cbee00c038cbee00 (HEAD -> main)',
  'Merge: 1111111 2222222',
  'Author: A Person <a@example.com>',
  'Date:   Thu Dec 24 10:00:00 2026 +0000',
  '',
  '    fix: the subject',
  '    ',
  '    A body that says why.',
  '',
  'commit 2e605eaa002e605eaa002e605eaa002e605eaa00',
  'Author: B Person <b@example.com>',
  'Date:   Wed Dec 23 10:00:00 2026 +0000',
  '',
  '    feat: another',
  '',
].join('\n');

describe('git log', () => {
  it('makes a table of the one-line form, decorations in the subject', () => {
    expect(gitLogTable('git log --oneline', ONELINE)).toEqual({
      kind: 'table',
      columns: [{ label: 'Commit' }, { label: 'Subject' }],
      rows: [
        ['c038cbee', '(HEAD -> main) fix(desktop): shortcuts work'],
        ['2e605eaa', 'feat(web): home greets you'],
      ],
    });
  });

  it('finds git log behind -C, cd, a pipe and a wrapper', () => {
    for (const command of [
      'git -C ../x log --oneline',
      'git --no-pager log --oneline -n 2',
      'git log --oneline | head',
      'cd x && git log --oneline',
      'timeout 5 git log --pretty=oneline',
      "git log --format='%h %s'",
      'git log --pretty=format:"%H %s"',
    ])
      expect(gitLogTable(command, ONELINE)?.rows, command).toHaveLength(2);
  });

  it('makes a table of whole records, with their authors and dates', () => {
    const card = gitLogTable('git log -2', MEDIUM);
    expect(card?.columns.map((c) => c.label)).toEqual(['Commit', 'Subject', 'Author', 'Date']);
    expect(card?.rows[0]).toEqual([
      'c038cbee00c038cbee00c038cbee00c038cbee00',
      '(HEAD -> main) fix: the subject',
      'A Person <a@example.com>',
      'Thu Dec 24 10:00:00 2026 +0000',
    ]);
    expect(card?.rows[1][1]).toBe('feat: another');
  });

  it('leaves out the date column when the records have none', () => {
    const short = MEDIUM.replace(/^Date:.*\n/gm, '');
    expect(gitLogTable('git log --format=short', short)?.columns.map((c) => c.label)).toEqual([
      'Commit',
      'Subject',
      'Author',
    ]);
  });

  it('gives no card for another command, another format or output it cannot read whole', () => {
    const none: [string, string][] = [
      ['git status', ONELINE],
      ['echo git log --oneline', ONELINE],
      ['git log', ONELINE],
      ["git log --format='%h %an'", ONELINE],
      ['git log --oneline --pretty=%an', ONELINE],
      ['git log --format=fuller', MEDIUM],
      ['git log --oneline && git status', `${ONELINE}On branch main\n`],
      ['git log --oneline --graph', '* c038cbee fix: x\n'],
      ['git log --stat', `${MEDIUM}\n a.ts | 2 +-\n`],
      ['git log', MEDIUM.slice(0, MEDIUM.indexOf('    feat'))],
      ['git log', 'commit c038cbee00\nAuthor: A\n'],
    ];
    for (const [command, output] of none) expect(gitLogTable(command, output), command).toBeUndefined();
  });

  it('counts the commits past the cap', () => {
    const out = Array.from({ length: 250 }, (_, i) => `abc${String(i).padStart(4, '0')} commit ${i}`).join('\n');
    expect(gitLogTable('git log --oneline', out)?.more).toBe(50);
  });
});

describe('JSON', () => {
  it('is a table when it is rows, else a tree', () => {
    expect(jsonCard('[{"a":1},{"a":2}]\n')).toMatchObject({ kind: 'table', rows: [[1], [2]] });
    expect(jsonCard('[1,2,3]')).toEqual({ kind: 'json', text: '[1,2,3]' });
    expect(jsonCard(' {"a":{"b":1}} ')).toEqual({ kind: 'json', text: '{"a":{"b":1}}' });
  });

  it('gives no card for a lone value, for text around it or for JSON cut short', () => {
    for (const out of ['42', '"hello"', 'true', 'null', 'ok {"a":1}', '{"a":1}\n{"a":2}', '[1,2,', '{', ''])
      expect(jsonCard(out), out).toBeUndefined();
  });

  it('gives no card for megabytes of JSON', () => {
    expect(jsonCard(JSON.stringify(Array.from({ length: 500_000 }, () => 'abcdefg')))).toBeUndefined();
  });
});

describe('a detector', () => {
  it('gives no card for plain output', () => {
    expect(outputCard('ls', 'a.ts\nb.ts')).toBeUndefined();
  });

  it('reads nothing from output long enough to have been cut', () => {
    expect(outputCard('tsc', `${tsc(2)}\n${'x\n'.repeat(500_000)}`)).toBeUndefined();
  });

  it('stays quick on long lines made to make a pattern backtrack', () => {
    const lines = [
      'a.c:'.repeat(200_000),
      'a(1,1'.repeat(200_000),
      `${'(1,1): error TS1: '.repeat(50_000)}\u2028`,
      `a.c:1:1: error${' '.repeat(800_000)}`,
      `${'a:1:1 - '.repeat(100_000)}`,
      '\u001b['.repeat(400_000),
      `\u001b]${'0'.repeat(800_000)}`,
      `commit abcdef1 (${')('.repeat(400_000)}`,
      `[${'['.repeat(200_000)}`,
    ];
    const started = performance.now();
    for (const line of lines) {
      outputCard('git log --oneline', line);
      outputCard('git log', line);
      problemsFrom(line.repeat(5));
    }
    outputCard('git log --oneline', 'x:1:1: \n'.repeat(100_000));
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it('never throws', () => {
    expect(outputCard(undefined as unknown as string, 'abc1234 x')).toBeUndefined();
  });
});
