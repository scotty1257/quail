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
    expect(outputCard('tsc', out, false)).toMatchObject({
      kind: 'problems',
      items: [{ file: 'src/a.ts', code: 'TS2304' }],
    });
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

const CLANG_LINK = [
  "a.c:3:7: warning: unused variable 'x' [-Wunused-variable]",
  '    3 |   int x = 1;',
  '      |       ^',
  'a.c:4:3: warning: ignoring return value [-Wunused-result]',
  '2 warnings generated.',
  'Undefined symbols for architecture arm64:',
  '  "_missing", referenced from:',
  '      _main in a-12ab34.o',
  'ld: symbol(s) not found for architecture arm64',
  'clang: error: linker command failed with exit code 1 (use -v to see invocation)',
].join('\n');

const SWIFT_TEST = [
  'Building for debugging...',
  "/Users/x/T/Sources/T/T.swift:2:9: warning: initialization of immutable value 'y' was never used",
  "Test Suite 'All tests' started at 2026-12-24 10:00:00.000.",
  "Test Case '-[TTests.ATests testA]' started.",
  '/Users/x/T/Tests/TTests/T.swift:3: error: -[TTests.ATests testA] : XCTAssertEqual failed: ("1") is not equal to ("2")',
  "Test Case '-[TTests.ATests testA]' failed (0.002 seconds).",
  '\t Executed 1 test, with 1 failure (0 unexpected) in 0.002 (0.003) seconds',
].join('\n');

describe('a problems card never hides why a command failed', () => {
  it('gives no card for clang warnings beside a linker error', () => {
    expect(outputCard('clang -Wall a.c', CLANG_LINK, true)).toBeUndefined();
    expect(outputCard('clang -Wall a.c 2>&1 | tail -20', CLANG_LINK, false)).toBeUndefined();
  });

  it('lists the failure of a swift test, which has no column', () => {
    expect(outputCard('swift test', SWIFT_TEST, true)).toMatchObject({
      kind: 'problems',
      items: [
        { severity: 'warning', line: 2, column: 9 },
        { severity: 'error', file: '/Users/x/T/Tests/TTests/T.swift', line: 3 },
      ],
    });
    expect(problemsFrom(SWIFT_TEST)?.items[1]).not.toHaveProperty('column');
  });

  it('gives no card for warnings alone when the command failed', () => {
    expect(outputCard('make', 'a.c:1:2: warning: x', true)).toBeUndefined();
    expect(outputCard('make', 'a.c:1:2: warning: x', false)?.kind).toBe('problems');
  });

  it('gives no card beside an error with no location', () => {
    for (const line of [
      'ld: library not found for -lfoo',
      '/usr/bin/ld: error: cannot open output file',
      'clang: error: linker command failed with exit code 1',
      "error: cannot find module 'x'",
      "error TS5083: Cannot read file '/x/tsconfig.json'.",
      'error[E0601]: `main` function not found in crate `x`',
      'fatal error: too many errors emitted, stopping now',
      'Undefined symbols for architecture arm64:',
      'make: *** [a.o] Segmentation fault: 11',
      'make[2]: *** No rule to make target `x`.  Stop.',
    ])
      expect(problemsFrom(`a.c:1:2: error: x\n${line}`), line).toBeUndefined();
  });

  it('keeps the card beside a compiler summary', () => {
    for (const line of [
      '1 error generated.',
      '2 warnings and 1 error generated.',
      'Found 2 errors in 1 file.',
      'error: could not compile `x` (bin "x") due to 1 previous error',
      'error: aborting due to 2 previous errors',
      'ld: warning: ignoring duplicate libraries',
      'make: *** Waiting for unfinished jobs....',
      'error: SwiftCompile normal arm64 failed with a nonzero exit code. Command line:     cd /x',
      'error: Build failed',
      'error: Recipe `build` failed on line 3 with exit code 1',
      'error: script "build" exited with code 2',
    ])
      expect(problemsFrom(`a.c:1:2: error: x\n${line}`)?.items, line).toHaveLength(1);
  });
});

describe('a build tool saying a step failed', () => {
  const reports = [
    'make: *** [a.o] Error 1',
    'make[2]: *** [Makefile:12: a.o] Error 1',
    'gmake: *** [all] Error 2',
    'FAILED: CMakeFiles/a.dir/a.c.o \nninja: build stopped: subcommand failed.',
  ];

  it('leaves the card of the error it is about', () => {
    for (const report of reports)
      expect(outputCard('make', `a.c:1:2: error: x\n${report}`, true)?.kind, report).toBe('problems');
  });

  it('gives no card when only a warning was located', () => {
    for (const report of reports)
      expect(outputCard('make', `a.c:1:2: warning: x\n${report}`, true), report).toBeUndefined();
  });
});

describe('text that only quotes a compiler error', () => {
  const quoted = 'src/a.ts:12:5: error: quoted';

  it('gives no card for a command that only reads or searches', () => {
    for (const command of [
      'cat src/tools/outputshape.ts',
      'git show HEAD',
      'git log -p',
      'git -C x diff',
      'git stash show -p',
      'cat a | sort | uniq -c | tr a b | wc -l | nl | column -t | tee out',
      'git log -p | cut -c1-80',
      'export A=1 && sleep 1 && pwd && true && [ -f a ] && cat a',
      'for f in *; do cat $f; done',
      'for F in a b\ndo grep error "$F"\ndone',
      'grep -rn "error:" src test',
      'cd x && rg error: | head -5',
      "sed -n 1,9p a.ts | awk '{print}'",
      'find . -name "*.log" -exec tail -n 3 {} +',
      'timeout 5 /bin/cat a.log',
      'curl -s https://example.com/log | jq -r .log',
      "sh -c 'cat x'",
      "bash -lc 'cd y && grep error x | head'",
    ])
      expect(outputCard(command, quoted, false), command).toBeUndefined();
  });

  it('keeps the card of a compiler whose output is filtered', () => {
    for (const command of [
      'tsc | head',
      'tsc --noEmit 2>&1 | grep error',
      'cd x && swift build',
      'git stash && tsc',
      "sh -c 'tsc | head'",
      'export A=1 && tsc | sort',
      'for f in a; do tsc $f; done',
      // An option the parser does not know makes every later word a possible program, `test` included.
      'caffeinate -di make test',
    ])
      expect(outputCard(command, quoted, false)?.kind, command).toBe('problems');
  });

  it('takes no quoted, diffed or logged text for a source file', () => {
    for (const line of [
      "expect(x, 'a.c:1:2: error: y')",
      '  `a.c:1:2: error: y`',
      'see `a.c:1:2: error: y',
      'x("a.c:1:2: error: y',
      'http://host/a.js:1:2: error: y',
      'INFO: a.c:1:2: error: y',
      'src/x.ts:4:a.c:1:2: error: y',
      '+a.c:1:2: error: y',
      '-a.c:1:2: error: y',
      'app.server:12: error: refused',
      'db.pool.worker:12:1: error: refused',
      'a.c_x:1:2: error: y',
    ])
      expect(problemsFrom(line), line).toBeUndefined();
    expect(problemsFrom('conf/app.server:12: error: x')).toBeDefined();
    expect(problemsFrom('Main.java:12: error: x')).toBeDefined();
  });
});

const SWIFT_BUILD = [
  'Building for debugging...',
  'error: SwiftCompile normal arm64 failed with a nonzero exit code. Command line:     cd /x',
  "/x/Sources/a/main.swift:1:14: \u001b[1;31merror: \u001b[1;39mcannot convert value of type 'String'\u001b[0;0m",
  '\u001b[0;36m1 |\u001b[0;0m let a: Int = "x"',
  "  |              `- \u001b[1;31merror: \u001b[1;39mcannot convert value of type 'String'\u001b[0;0m",
  "/x/Sources/a/main.swift:1:14: error: cannot convert value of type 'String'",
  'Failed frontend command:',
  '/usr/bin/swift-frontend -frontend -emit-module /x/Sources/a/main.swift -target arm64-apple-macos12.0',
  'error: Build failed',
].join('\n');

describe('an error whose file cannot be listed', () => {
  it('lists a tsc error in any file', () => {
    const out = [
      "a.ts(1,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "tsconfig.json(2,32): error TS6046: Argument for '--target' option must be 'es5'.",
      'b.unknown:1:2 - error TS1005: x',
    ].join('\n');
    expect(problemsFrom(out)?.items.map((i) => i.file)).toEqual(['a.ts', 'tsconfig.json', 'b.unknown']);
  });

  it('gives no card rather than one without it', () => {
    for (const line of [
      'parser.y:3:1: error: syntax error',
      'boot.S:3:1: error: unknown directive',
      'Makefile:3: error: x',
      'Makefile:3: *** missing separator.  Stop.',
      'pkg:build: src/a.ts(1,2): error TS1005: x',
    ])
      expect(problemsFrom(`a.c:1:2: error: x\n${line}`), line).toBeUndefined();
    expect(problemsFrom('a.c:1:2: error: x\nparser.y:3:1: warning: y')?.items).toHaveLength(1);
  });
});

describe('a swift build that fails', () => {
  it('shows its error once', () => {
    const card = outputCard('swift build', SWIFT_BUILD, true);
    expect(card?.kind === 'problems' && card.items).toEqual([
      {
        file: '/x/Sources/a/main.swift',
        line: 1,
        column: 14,
        severity: 'error',
        message: "cannot convert value of type 'String'",
      },
    ]);
    expect(card).not.toHaveProperty('more');
  });
});

describe('JSON beyond its one array', () => {
  it('stays a tree, so nothing beside the array is lost', () => {
    for (const out of [
      '{"status":"failed","error":"quota exceeded","results":[{"a":1},{"a":2}]}',
      '{"compilerOptions":{"strict":true},"references":[{"path":"a"},{"path":"b"}]}',
    ])
      expect(jsonCard(out)).toEqual({ kind: 'json', text: out });
    expect(jsonCard('{"items":[{"a":1},{"a":2}]}')?.kind).toBe('table');
  });

  it('keeps a large id as written, in a tree', () => {
    const out = '[{"id":1234567890123456789},{"id":2}]';
    expect(jsonCard(out)).toEqual({ kind: 'json', text: out });
  });
});

describe('a detector', () => {
  it('gives no card for plain output', () => {
    expect(outputCard('ls', 'a.ts\nb.ts', false)).toBeUndefined();
  });

  it('reads nothing from output long enough to have been cut', () => {
    expect(outputCard('tsc', `${tsc(2)}\n${'x\n'.repeat(500_000)}`, false)).toBeUndefined();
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
      outputCard('git log --oneline', line, false);
      outputCard('git log', line, true);
      problemsFrom(line.repeat(5));
    }
    outputCard('git log --oneline', 'x:1:1: \n'.repeat(100_000), false);
    expect(performance.now() - started).toBeLessThan(30_000);
  }, 60_000);

  it('never throws', () => {
    expect(outputCard(undefined as unknown as string, 'abc1234 x', false)).toBeUndefined();
  });
});
