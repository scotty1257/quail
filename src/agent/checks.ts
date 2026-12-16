import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';

/**
 * Compiler and test feedback without configuration: when `[checks] verify` isn't set, detect the
 * project's build (and, with `checks.auto = "test"`, its tests) so every turn that edits code ends
 * with real diagnostics the model has to fix. Output is condensed to the lines that matter.
 */

export type AutoChecks = 'off' | 'build' | 'test';

const onPath = (bin: string) => (process.env.PATH ?? '').split(delimiter).some((d) => d && existsSync(join(d, bin)));

function readJson(p: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function rootFiles(cwd: string): string[] {
  try {
    return readdirSync(cwd);
  } catch {
    return [];
  }
}

/** The build/type-check command for this project, if one can be found. */
export function detectBuild(cwd: string): string | undefined {
  const files = rootFiles(cwd);
  if (files.includes('tsconfig.json') && existsSync(join(cwd, 'node_modules', '.bin', 'tsc')))
    return 'npx --no-install tsc --noEmit -p . --pretty false';
  if (files.includes('Cargo.toml') && onPath('cargo')) return 'cargo check --quiet --message-format short';
  if (files.includes('go.mod') && onPath('go')) return 'go build ./... && go vet ./...';
  const sln = files.find((f) => /\.(sln|slnx)$/.test(f)) ?? files.find((f) => /\.(cs|fs|vb)proj$/.test(f));
  if (sln && onPath('dotnet')) return `dotnet build "${sln}" --nologo -v q -clp:NoSummary -p:GenerateFullPaths=false`;
  if (files.some((f) => /^(pyproject\.toml|setup\.py|setup\.cfg)$/.test(f))) {
    if (existsSync(join(cwd, 'node_modules', '.bin', 'pyright')) || onPath('pyright')) return 'pyright';
    if (onPath('mypy') && /\[tool\.mypy\]/.test(safeRead(join(cwd, 'pyproject.toml')))) return 'mypy .';
  }
  if (files.includes('CMakeLists.txt') && existsSync(join(cwd, 'build', 'CMakeCache.txt')))
    return 'cmake --build build';
  return undefined;
}

/** The test command for this project, if one can be found. */
export function detectTest(cwd: string): string | undefined {
  const files = rootFiles(cwd);
  if (files.includes('package.json')) {
    const test = (readJson(join(cwd, 'package.json'))?.scripts as Record<string, string> | undefined)?.test;
    if (test && !/no test specified/.test(test)) return 'npm test --silent';
  }
  if (files.includes('Cargo.toml') && onPath('cargo')) return 'cargo test --quiet';
  if (files.includes('go.mod') && onPath('go')) return 'go test ./...';
  const sln = files.find((f) => /\.(sln|slnx)$/.test(f));
  if (sln && onPath('dotnet')) return `dotnet test "${sln}" --nologo -v q`;
  if (
    (files.includes('pytest.ini') ||
      files.includes('tests') ||
      /\[tool\.pytest/.test(safeRead(join(cwd, 'pyproject.toml')))) &&
    onPath('pytest')
  )
    return 'pytest -q -x';
  return detectUnittest(cwd, files);
}

const isTestFile = (f: string) => /^test_.*\.py$|_test\.py$/.test(f);

/** unittest's default pattern is `test*.py`, so a folder of only `*_test.py` files needs its own. */
const patternFor = (files: string[]) => (files.some((f) => /^test_.*\.py$/.test(f)) ? '' : " -p '*_test.py'");

/**
 * The built-in `unittest` command for a Python project with `test_*.py` or `*_test.py` files in its root or in
 * `tests/`, so a project without pytest still gets a test command. Two listings at most, never a recursive walk.
 * Root discovery skips a `tests/` folder that isn't a package (no namespace packages since Python 3.11), so then
 * discovery starts there.
 */
function detectUnittest(cwd: string, files: string[]): string | undefined {
  const python = onPath('python3') ? 'python3' : onPath('python') ? 'python' : undefined;
  if (!python) return undefined;
  const rootTests = files.filter(isTestFile);
  if (rootTests.length) {
    const pattern = patternFor(rootTests);
    return pattern ? `${python} -m unittest discover${pattern}` : `${python} -m unittest`;
  }
  if (!files.includes('tests')) return undefined;
  const inTests = rootFiles(join(cwd, 'tests'));
  const testFiles = inTests.filter(isTestFile);
  if (!testFiles.length) return undefined;
  const pattern = patternFor(testFiles);
  if (!pattern && inTests.includes('__init__.py')) return `${python} -m unittest`;
  return `${python} -m unittest discover -s tests${pattern}`;
}

function safeRead(p: string): string {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

/** The verify command to use when none is configured. */
export function autoVerify(cwd: string, mode: AutoChecks): string {
  if (mode === 'off') return '';
  const build = detectBuild(cwd);
  const test = mode === 'test' ? detectTest(cwd) : undefined;
  // npm test usually builds/type-checks too, but a fast type-check first gives cleaner errors.
  return [build, test].filter(Boolean).join(' && ');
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
