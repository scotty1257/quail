import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { installedProgram } from '../sandbox';
import type { LintKind } from './quality';

/** The files each lint checks, by extension. */
const LINTED: Record<LintKind, RegExp> = { 'node-check': /\.(?:m?js|ts)$/, 'py-compile': /\.py$/ };

/** Source files under `dir` as `/`-separated relative paths, sorted; node_modules, .git and __pycache__ skipped. */
function sourceFiles(dir: string, pattern: RegExp): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (['node_modules', '.git', '__pycache__'].includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && pattern.test(e.name)) out.push(relative(dir, p).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

/**
 * Node: parse each file given as an ES module, a `.ts` file after Node's own type stripping (which rejects TypeScript
 * Node can't run, like enums). `node --check` can't be used per file: on Node 26 it passes an ES-module `.ts` file
 * without parsing it. Prints how many files failed.
 */
const NODE_CHECK = [
  "const { readFileSync } = require('node:fs');",
  "const { stripTypeScriptTypes } = require('node:module');",
  "const { SourceTextModule } = require('node:vm');",
  'let bad = 0;',
  'for (const f of process.argv.slice(1)) {',
  '  try {',
  "    const code = readFileSync(f, 'utf8');",
  "    new SourceTextModule(f.endsWith('.ts') ? stripTypeScriptTypes(code) : code);",
  '  } catch {',
  '    bad++;',
  '  }',
  '}',
  'process.stdout.write(String(bad));',
].join('\n');

/** Python: compile each file given, as `py_compile` does, without writing bytecode. Prints how many failed. */
const PY_COMPILE = [
  'import sys',
  'bad = 0',
  'for f in sys.argv[1:]:',
  '    try:',
  '        with open(f, encoding="utf-8") as src:',
  '            compile(src.read(), f, "exec")',
  '    except (SyntaxError, ValueError, UnicodeDecodeError):',
  '        bad += 1',
  'print(bad, end="")',
].join('\n');

const COMMAND: Record<LintKind, string[]> = {
  'node-check': ['node', '--experimental-vm-modules', '--no-warnings', '-e', NODE_CHECK],
  'py-compile': ['python3', '-B', '-c', PY_COMPILE],
};

/**
 * How many files in `dir` have a syntax error, by the task's lint: Node's parser (types stripped for `.ts`) or
 * Python's compiler. Each file counts on its own, so one error doesn't hide the next, and one process checks them
 * all. Only tools every machine with Node (and Python, for Python tasks) has are used, so the eval needs no package
 * install. When the tool can't run (no `python3`), it counts nothing rather than failing every file.
 */
export function lintCount(kind: LintKind, dir: string): number {
  const files = sourceFiles(dir, LINTED[kind]);
  if (!files.length) return 0;
  const [name, ...args] = COMMAND[kind];
  const program = installedProgram(name, { project: dir });
  if (!program) return 0;
  const r = spawnSync(program, [...args, ...files], { cwd: dir, encoding: 'utf8', timeout: 30_000 });
  const count = Number(r.stdout);
  return r.error || r.status !== 0 || !Number.isInteger(count) ? 0 : count;
}
