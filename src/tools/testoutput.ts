import { normalizeText } from '../util/text';

/**
 * Test runs whose output is longer than this get a summary. Shorter output is already cheap to read whole, and a
 * summary would only hide context.
 */
const SUMMARY_FROM = 4000;
/** The summary's budget, under the 3,000 characters promised to callers, leaving room for the "more" line. */
const BUDGET = 2900;
/** Lines past this are cut: a minified bundle or a long diff line says nothing a model can use. */
const MAX_LINE = 240;
/** How many lines beyond the essential ones a failure may keep when there is room. */
const MAX_EXTRA = 24;

/**
 * A stack frame or traceback entry inside a dependency or the runtime itself: never where the test went wrong.
 * React's render frames under node_modules are what buried the jest error in the glm-flash sessions.
 */
const INTERNAL = /node_modules|\(node:|\bat node:|\binternal\/|\/lib\/python\d|site-packages|<frozen /;
/** Separator lines the runners draw between failures. */
const RULE = /^\s*([-=]{20,}|(_ )+_?|⎯{3,}.*)$/;

/** One failing test as the runner printed it: its title lines first. */
interface Block {
  lines: string[];
  title: number;
}

/** How to read one test runner's failure report. */
interface Runner {
  /** Where the failure report starts; -1 when this runner's report isn't in the output. */
  start: (lines: string[]) => number;
  /** A line that begins a failing test's block. */
  header: RegExp;
  /** A line that ends the block in progress (the next header ends it too). */
  end?: RegExp;
  /** A stack frame or traceback location. */
  frame: RegExp;
  /** The line that says what went wrong (never a frame); by default the first line after the title. */
  error?: RegExp;
  /**
   * The runner's totals lines; the last match of each is kept. A report without the first one isn't recognised, so a
   * log with an `ERROR:` line and an `OK` line is not mistaken for unittest.
   */
  totals: RegExp[];
  /** Shortens a line without losing what it says (pytest's long underscore rules round a test name). */
  tidy?: (line: string) => string;
}

const firstIndex = (re: RegExp) => (lines: string[]) => lines.findIndex((l) => re.test(l));

const RUNNERS: Runner[] = [
  // vitest: a "Failed Tests" banner, then ` FAIL  file > suite > name` blocks split by ⎯ rules.
  {
    start: firstIndex(/^⎯+ Failed (Tests|Suites) \d+ ⎯+$/),
    header: /^\s*FAIL\s+\S/,
    end: /^⎯{3,}|^\s*Test Files\s/,
    frame: /^\s*(❯|at) /,
    totals: [/^\s*Test Files\s+\d/, /^\s*Tests\s+\d/],
  },
  // jest: `● Suite › name` blocks; with several files, a "Summary of all failing tests" repeats them at the end.
  {
    start: (lines) => {
      const summary = lines.findIndex((l) => l.startsWith('Summary of all failing tests'));
      return summary >= 0 ? summary : lines.findIndex((l) => /^\s*● (?!Console$)/.test(l));
    },
    header: /^\s*● (?!Console$)/,
    end: /^(Test Suites:|Tests:|PASS |FAIL )|^\s*● Console$/,
    frame: /^\s*at /,
    totals: [/^Test Suites:\s/, /^Tests:\s/],
  },
  // node:test's spec reporter: a `✖ failing tests:` section of `test at file:line` + `✖ name` blocks.
  {
    // After the section's own `✖` line, which would otherwise read as a failure.
    start: (lines) => {
      const at = lines.indexOf('✖ failing tests:');
      return at < 0 ? at : at + 1;
    },
    header: /^(test at |✖ )/,
    frame: /^\s*at /,
    totals: [/^ℹ tests \d/, /^ℹ pass \d/, /^ℹ fail \d/],
  },
  // pytest: a FAILURES (or ERRORS) section of `___ test_name ___` blocks; `E   ` lines say what went wrong.
  {
    start: firstIndex(/^=+ (FAILURES|ERRORS) =+$/),
    header: /^_{3,} .+ _{3,}$/,
    end: /^=+ .+ =+$/,
    frame: /^\S+:\d+:(\s|$)/,
    error: /^E\s/,
    totals: [/^=+ .*\b\d+ (failed|passed|errors?)\b.* =+$/],
    tidy: (l) => l.replace(/^_{3,} (.+?) _{3,}$/, '___ $1 ___').replace(/^=+ (.+?) =+$/, '$1'),
  },
  // unittest: `FAIL:`/`ERROR:` blocks holding a traceback; the exception is the first unindented line after it.
  {
    start: firstIndex(/^(FAIL|ERROR): /),
    header: /^(FAIL|ERROR): /,
    end: /^={20,}$|^Ran \d+ tests? in /,
    frame: /^\s*File "/,
    error: /^(?!Traceback)[A-Za-z_][\w.]*(:|$)/,
    totals: [/^Ran \d+ tests? in /, /^(FAILED|OK)\b/],
  },
  // cargo test: `---- name stdout ----` blocks with the panic, then a `failures:` list and the result line.
  {
    start: firstIndex(/^---- \S+ stdout ----$/),
    header: /^---- \S+ stdout ----$/,
    end: /^failures:$|^test result: /,
    frame: /panicked at /,
    error: /^(?!note: )\S/,
    totals: [/^test result: FAILED\b/],
  },
];

/** The failing tests' blocks from `start` on: each runs from a header to the next header or end line. */
function blocksOf(lines: string[], start: number, r: Runner): Block[] {
  const blocks: Block[] = [];
  let open: Block | undefined;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (r.header.test(line)) {
      // A header right after a title is more of the same title (vitest's shared error, node's `test at` line).
      if (open && open.title === open.lines.length) open.title = open.lines.push(line);
      else {
        open = { lines: [line], title: 1 };
        blocks.push(open);
      }
    } else if (r.end?.test(line)) open = undefined;
    else open?.lines.push(line);
  }
  return blocks;
}

/** `lines` without their shared indent, with blank lines, rules and internal frames gone and long lines cut. */
function tidyLines(lines: string[], r: Runner): string[] {
  const kept = lines
    .map((l) => l.trimEnd())
    .filter((l) => l && !RULE.test(l) && !(r.frame.test(l) && INTERNAL.test(l)))
    .map((l) => (r.tidy ? r.tidy(l) : l));
  const indent = Math.min(...kept.map((l) => /^\s*/.exec(l)?.[0].length ?? 0));
  return kept.map((l) => {
    const s = l.slice(indent);
    return s.length > MAX_LINE ? `${s.slice(0, MAX_LINE)}…` : s;
  });
}

/** A block ready to print: its lines and which of them must stay (title, first error, first frame of the project). */
interface Failure {
  lines: string[];
  title: number;
  essential: Set<number>;
}

function failureOf(b: Block, r: Runner): Failure {
  const title = tidyLines(b.lines.slice(0, b.title), r);
  const body = tidyLines(b.lines.slice(b.title), r);
  const lines = [...title, ...body];
  const essential = new Set(title.map((_, i) => i));
  const isFrame = (l: string) => r.frame.test(l);
  const error = body.findIndex((l) => !isFrame(l) && (r.error ?? /\S/).test(l));
  if (error >= 0) essential.add(title.length + error);
  // Internal frames are already gone, so the first frame left is in the project.
  const frame = body.findIndex(isFrame);
  if (frame >= 0) essential.add(title.length + frame);
  return { lines, title: title.length, essential };
}

/** A failure's lines: the essential ones plus up to `extra` others, in the order printed; `'title'` keeps the name. */
function render(f: Failure, extra: number | 'title'): string[] {
  if (extra === 'title') return f.lines.slice(0, 1);
  let left = extra;
  return f.lines.filter((_, i) => f.essential.has(i) || left-- > 0);
}

/** Failures one after another, with a blank line around any that takes more than one line. */
function join(parts: string[][]): string {
  let text = '';
  parts.forEach((p, i) => {
    if (i) text += p.length > 1 || parts[i - 1].length > 1 ? '\n\n' : '\n';
    text += p.join('\n');
  });
  return text;
}

/** The summary of `failures` and `totals` that fits the budget, keeping as much of each failure as it can. */
function fit(failures: Failure[], totals: string[]): string {
  const tail = `\n\n${totals.join('\n')}`;
  const fits = (parts: string[][], more = '') => join(parts).length + more.length + tail.length <= BUDGET;
  for (let extra = MAX_EXTRA; extra >= 0; extra--) {
    const parts = failures.map((f) => render(f, extra));
    if (fits(parts)) return join(parts) + tail;
  }
  // Even the essentials don't fit: name every failure that fits, then give the first ones their error and frame.
  const parts: string[][] = [];
  for (const f of failures) {
    const more = `\n… and ${failures.length - parts.length - 1} more failing tests`;
    if (!fits([...parts, render(f, 'title')], more)) break;
    parts.push(render(f, 'title'));
  }
  const left = failures.length - parts.length;
  const more = left ? `\n… and ${left} more failing tests` : '';
  for (let i = 0; i < parts.length; i++) {
    const full = render(failures[i], 0);
    const tried = parts.with(i, full);
    if (!fits(tried, more)) break;
    parts[i] = full;
  }
  return join(parts) + more + tail;
}

/**
 * A short account of a failing test run, for run_command to give the model instead of the whole output: each failing
 * test's name, its first error line and the first stack frame in the project (frames under node_modules and in the
 * runtime are dropped), then the runner's totals, in under 3,000 characters. Undefined when `out` is 4,000 characters
 * or shorter, or holds no failure report from a runner it knows (vitest, jest, node:test, pytest, unittest, cargo):
 * a log that merely says `ERROR` or `FAIL` passes through unchanged.
 */
export function summarizeTestOutput(out: string): string | undefined {
  if (out.length <= SUMMARY_FROM) return;
  const lines = normalizeText(out).split('\n');
  for (const r of RUNNERS) {
    const start = r.start(lines);
    if (start < 0) continue;
    const blocks = blocksOf(lines, start, r);
    const totals = r.totals.flatMap((re) => lines.findLast((l) => re.test(l)) ?? []).map((l) => tidyLines([l], r)[0]);
    if (!blocks.length || !lines.some((l) => r.totals[0].test(l))) continue;
    return fit(
      blocks.map((b) => failureOf(b, r)),
      totals,
    );
  }
}

const IMPORTANT =
  /\b(error|errors|failed|failure|fail|panic|panicked|exception|traceback|assert|expected|undefined|cannot|not found|unresolved|mismatch)\b|✗|✘|×|FAIL|ERR!|^\s*at\s|-->|^E\s/i;
const NOISE =
  /^\s*$|^npm (WARN|notice)|^\s*Compiling |^\s*Checking |^\s*Downloaded |^\s*Finished |^\s*Running |^\s*Determining projects|^\s*Restored /;

/**
 * Keep what a model needs from long build/test output: the diagnostic lines with a little context,
 * deduplicated, plus the tail (where summaries live). Short output passes through untouched.
 */
export function condenseOutput(output: string, max = 6000): string {
  if (output.length <= max) return output;
  const lines = output.split('\n').filter((l) => !NOISE.test(l));
  const keep = new Set<number>();
  lines.forEach((l, i) => {
    if (IMPORTANT.test(l)) for (let k = i - 1; k <= i + 3; k++) if (k >= 0 && k < lines.length) keep.add(k);
  });
  const tailStart = Math.max(0, lines.length - 15);
  for (let i = tailStart; i < lines.length; i++) keep.add(i);
  const seen = new Set<string>();
  const out: string[] = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    const l = lines[i].length > 400 ? `${lines[i].slice(0, 400)}…` : lines[i];
    if (seen.has(l) && !/^\s*$/.test(l)) continue;
    seen.add(l);
    if (i !== last + 1) out.push('⋮');
    out.push(l);
    last = i;
  }
  let text = out.join('\n');
  if (text.length > max) text = `${text.slice(0, Math.floor(max * 0.7))}\n⋮\n${text.slice(-Math.floor(max * 0.28))}`;
  return text;
}

/** A stack frame inside Node itself: never where a test failed. */
const NODE_FRAME = /^\s*at .*\(node:[^)]*\)\s*$|^\s*at node:/;

/**
 * Cut test output down to why it failed, within `max` characters: node:test's `✖ failing tests:` section without
 * Node's own stack frames, or unittest's FAIL/ERROR blocks and summary. Other output keeps its diagnostic lines and
 * tail (`condenseOutput`). For `quail eval --record`, which keeps a failed hidden check's output.
 */
export function condenseTestOutput(output: string, max = 3000): string {
  const node = output.indexOf('✖ failing tests:');
  const unittest = output.search(/^(FAIL|ERROR): /m);
  let text = output;
  if (node >= 0) text = output.slice(node);
  else if (unittest >= 0) text = output.slice(unittest);
  text = text
    .split('\n')
    .filter((l) => !NODE_FRAME.test(l))
    .join('\n')
    .trim();
  const short = condenseOutput(text, max);
  return short.length <= max ? short : short.slice(-max);
}

/** A line about a test or file that passed, whatever its name says ("✓ test/heavy-fails.test.ts"). */
const PASSED_LINE = /^\s*(?:[✓✔√]|ok\b|PASS\b(?!:))|\.{3} ok$/i;

/** Failures counted on a line that starts like one that passed: "✓ 4 passed, ✗ 1 failed". */
const FAILED_AFTER_ALL = /[✕✖✗✘❌]|\b[1-9]\d* fail(?:ed|ing)?\b/i;

/** How test runners, compilers and interpreters say that something failed; a count of none ("0 failed") doesn't. */
const FAILED_LINE = [
  /\b[1-9]\d* (?:\w+ )?(?:fail(?:ed|ing|ures?)?|errors?)\b/i, // vitest, jest, pytest, cargo, mocha, tsc, bun
  /\b(?:fail(?:ed|ing|ures?)?|errors?)\s?[:=]\s*[1-9]|\bfail(?:ed)? [1-9]/i, // unittest, node:test, phpunit, maven, dotnet
  /^\s*(?:-+ )?(?:FAIL|ERROR|not ok|[×●])(?!\w)|[✕✖✗✘❌]|\bFAIL(?:ED|URES?)\b|: FAIL$|\(fail\)/, // go, jest, TAP, prove
  /\berror(?:\[\w+\]| [A-Z]+\d+)?:|\bERR!|\bnpm error\b|\[ERROR\]|\] Error \d/, // compilers, tsc, npm, maven, make
  /\b\w*(?:Error|Exception)(?: \[\w+\])?:|\bTraceback \(/, // Node, Python
  /\b(\d+)(?:\/| of )(?!\1\b)\d+ (?:\w+ )?pass/, // "4/5 tests passed"
];

/** Whether a command's output says that something failed. */
export function reportsFailure(output: string): boolean {
  return output
    .split('\n')
    .some((line) => (PASSED_LINE.test(line) ? FAILED_AFTER_ALL.test(line) : FAILED_LINE.some((re) => re.test(line))));
}

/** How a check says that all is well: in words, or, as compilers and linters do, by printing nothing. */
const SAYS_PASSED =
  /^\(no output\)|\b(?:pass(?:ed|es|ing)?|ok|success(?:ful|fully)?|succeeded|built in|no fixes|(?:no|0) (?:errors?|failures?|problems|issues))\b/im;

/** What is left of a command line without the operators that keep its exit code: `a && b`, `2>&1`, `&> log`. */
const withoutHonestOperators = (command: string) => command.replace(/&&|[<>]&|&>/g, ' ');

/**
 * Whether a command that exited 0 passed, for the repeated-call guard. Its output must not say that something failed.
 * Where the exit code may be another command's (`npm test | tail`, `make || true`, `make; echo done`) the output must
 * say that it passed as well: no list of the ways to fail is complete ("command not found"), and a check quail can't
 * read counts as one that didn't pass.
 */
export function commandPassed(command: string, output: string): boolean {
  if (reportsFailure(output)) return false;
  return !/[|;&\n`]|\$\(/.test(withoutHonestOperators(command.trim())) || SAYS_PASSED.test(output);
}
