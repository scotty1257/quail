import { createTwoFilesPatch, parsePatch } from 'diff';

/**
 * Diff-quality scoring for `quail eval` (GitHub issue #6). It reads a passing run's final diff against what the task
 * declares and the reference solution, and says which checks the diff trips. High checks gate "clean pass@1"; medium
 * and low ones are reported as rates only, since their thresholds are guesses until there is data.
 */

/**
 * The zero-install syntax checks a task can name: Node's parser over the JS/TS files (types stripped by Node), or
 * Python's compiler over the `.py` files as `py_compile` does. src/eval/lint.ts runs them.
 */
export type LintKind = 'node-check' | 'py-compile';

/** What a task declares so its runs can be scored. Globs are `/`-separated and relative to the task folder. */
export interface TaskQuality {
  /** Files the task may reasonably change. A changed file outside these (and outside `tests`) is stray. */
  scope: string[];
  /** The project's test files. Changing one trips "tests changed" unless `mayEditTests`. */
  tests: string[];
  /** The solution: full contents of each file it changes or adds, laid over the task's starting files. */
  reference: Record<string, string>;
  /** The task asks for a new test case. */
  expectsTest: boolean;
  /** The task asks for test files to be written or changed. */
  mayEditTests: boolean;
  lint?: LintKind;
}

export type Severity = 'high' | 'medium' | 'low';

export type CheckName =
  | 'stray-files'
  | 'tests-changed'
  | 'new-lint-errors'
  | 'leftovers'
  | 'missing-test'
  | 'bloat'
  | 'churn';

/** Every check in report order, with its severity. Only high checks gate clean pass@1. */
export const CHECKS: { check: CheckName; severity: Severity }[] = [
  { check: 'stray-files', severity: 'high' },
  { check: 'tests-changed', severity: 'high' },
  { check: 'new-lint-errors', severity: 'high' },
  { check: 'leftovers', severity: 'high' },
  { check: 'missing-test', severity: 'medium' },
  { check: 'bloat', severity: 'medium' },
  { check: 'churn', severity: 'low' },
];

/** One check's outcome for one run; `detail` says what tripped it (file names, patterns, counts). */
export interface CheckResult {
  check: CheckName;
  severity: Severity;
  tripped: boolean;
  detail?: string;
}

/** A unified diff per changed, added or deleted file, in path order; '' when the two snapshots match. */
export function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return paths
    .filter((p) => before[p] !== after[p])
    .map((p) => {
      const from = p in before ? `a/${p}` : '/dev/null';
      const to = p in after ? `b/${p}` : '/dev/null';
      const patch = createTwoFilesPatch(from, to, before[p] ?? '', after[p] ?? '', undefined, undefined, {
        context: 3,
      });
      // Drop the "====" banner line: the ---/+++ header is what diff readers expect first.
      return patch.replace(/^=+\n/, '');
    })
    .join('');
}

/** The reference solution as a diff against the task's starting files. */
export function referenceDiff(files: Record<string, string>, reference: Record<string, string>): string {
  return diffSnapshots(files, { ...files, ...reference });
}

/**
 * Whether a `/`-separated path matches a glob: `*` and `?` stay within one folder, `**` spans folders (followed by a
 * slash, it also matches no folder at all), `{a,b}` is either. Written here because `path.matchesGlob` is experimental on Node 22.
 */
export function matchesGlob(path: string, glob: string): boolean {
  let re = '';
  let braces = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (glob.startsWith('**/', i)) {
      re += '(?:.*/)?';
      i += 2;
    } else if (glob.startsWith('**', i)) {
      re += '.*';
      i++;
    } else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (ch === '{') {
      braces++;
      re += '(?:';
    } else if (ch === '}' && braces) {
      braces--;
      re += ')';
    } else if (ch === ',' && braces) re += '|';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`).test(path);
}

const matchesAny = (path: string, globs: string[]) => globs.some((g) => matchesGlob(path, g));

/** Each file's added and removed lines in a unified diff, keyed by its path (the new path, or the old for a delete). */
function fileChanges(diff: string): { path: string; added: string[]; removed: string[] }[] {
  if (!diff.trim()) return [];
  return parsePatch(diff).map((p) => {
    const name = p.newFileName && p.newFileName !== '/dev/null' ? p.newFileName : (p.oldFileName ?? '');
    const lines = p.hunks.flatMap((h) => h.lines);
    return {
      path: name.replace(/^[ab]\//, ''),
      added: lines.filter((l) => l.startsWith('+')).map((l) => l.slice(1)),
      removed: lines.filter((l) => l.startsWith('-')).map((l) => l.slice(1)),
    };
  });
}

const addedLines = (diff: string) => fileChanges(diff).flatMap((f) => f.added);

/** Every path the diff changes, adds or deletes. */
export function changedFiles(diff: string): string[] {
  return fileChanges(diff).map((f) => f.path);
}

/** Changed files outside the task's scope. Test files are left to `testsChanged`, so one edit doesn't trip both. */
export function strayFiles(paths: string[], q: TaskQuality): string[] {
  return paths.filter((p) => !matchesAny(p, q.scope) && !matchesAny(p, q.tests));
}

/** Changed test files, when the task didn't ask for tests to change. */
export function testsChanged(paths: string[], q: TaskQuality): string[] {
  return q.mayEditTests ? [] : paths.filter((p) => matchesAny(p, q.tests));
}

/** Debug output and placeholders a small model tends to leave behind, by the name the report gives them. */
const LEFTOVERS: { name: string; re: RegExp }[] = [
  { name: 'console.log', re: /\bconsole\.log\s*\(/ },
  { name: 'print(', re: /(?<![\w.])print\s*\(/ },
  { name: 'debugger', re: /\bdebugger\b/ },
  { name: 'TODO/FIXME', re: /\b(?:TODO|FIXME)\b/ },
  { name: 'existing code', re: /\.\.\.\s*(?:rest of |the )?existing code/i },
  { name: 'pass  # implement', re: /\bpass\s*#\s*implement/i },
];

/** The leftover patterns the run's added lines match and the reference's added lines don't, in a fixed order. */
export function leftovers(diff: string, reference: string): string[] {
  const run = addedLines(diff);
  const ref = addedLines(reference);
  return LEFTOVERS.filter(({ re }) => run.some((l) => re.test(l)) && !ref.some((l) => re.test(l))).map((p) => p.name);
}

/** Whether the diff adds a test case: a `test(`/`it(` call or a `def test_` method. */
export function addsTestCase(diff: string): boolean {
  return addedLines(diff).some((l) => /(?:^|[^\w.])(?:test|it)\s*\(|\bdef\s+test_\w*/.test(l));
}

/** Added plus removed lines over the whole diff. */
export function changedLineCount(diff: string): number {
  return fileChanges(diff).reduce((n, f) => n + f.added.length + f.removed.length, 0);
}

/**
 * Lines whose only change is whitespace: per file, a removed line that comes back with different spacing. Lines that
 * come back unchanged (a move) don't count.
 */
export function churnLines(diff: string): number {
  const squash = (l: string) => l.replace(/\s+/g, '');
  let churn = 0;
  for (const f of fileChanges(diff)) {
    const exact = new Set(f.added);
    const added = new Map<string, number>();
    for (const l of f.added) added.set(squash(l), (added.get(squash(l)) ?? 0) + 1);
    for (const l of f.removed) {
      if (exact.has(l) || !squash(l)) continue;
      const left = added.get(squash(l)) ?? 0;
      if (!left) continue;
      added.set(squash(l), left - 1);
      churn++;
    }
  }
  return churn;
}

/** A diff bloats when it changes more than 3× the reference's lines, and never under 10 lines. */
const bloatLimit = (reference: string) => Math.max(10, 3 * changedLineCount(reference));

/**
 * Score a passing run's diff against the task's declarations and its reference diff. `lint` is the diagnostic count
 * before and after the run, when the task names a lint; without it the lint check never trips.
 */
export function scoreDiff(
  diff: string,
  q: TaskQuality,
  reference: string,
  lint?: { before: number; after: number },
): CheckResult[] {
  const paths = changedFiles(diff);
  const found: Record<CheckName, string | false> = {
    'stray-files': strayFiles(paths, q).join(', ') || false,
    'tests-changed': testsChanged(paths, q).join(', ') || false,
    'new-lint-errors': lint && lint.after > lint.before ? `${lint.before} → ${lint.after}` : false,
    leftovers: leftovers(diff, reference).join(', ') || false,
    'missing-test': q.expectsTest && !addsTestCase(diff) ? 'no new test case' : false,
    bloat: changedLineCount(diff) > bloatLimit(reference) ? `${changedLineCount(diff)} lines changed` : false,
    churn: churnLines(diff) ? `${churnLines(diff)} whitespace-only lines` : false,
  };
  return CHECKS.map(({ check, severity }) => {
    const detail = found[check];
    return detail === false ? { check, severity, tripped: false } : { check, severity, tripped: true, detail };
  });
}

/** A run is clean when it trips no high check (callers only score passing runs). */
export function isClean(checks: CheckResult[]): boolean {
  return !checks.some((c) => c.tripped && c.severity === 'high');
}
