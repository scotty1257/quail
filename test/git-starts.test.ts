import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ESTree, parseSync } from 'vite'; // comes with vitest, which runs on it
import { describe, expect, it } from 'vitest';

/*
 * A command in the sandbox can write the project's .git, and git starts the programs that are named there. So quail asks
 * git about a project only through src/git/ask.ts, which switches them off. This keeps it so.
 */

const SRC = join(__dirname, '..', 'src');

/**
 * The files that hand `git` over as the program to start, or look as if they did: in how many places, and why they may.
 * With another place in one of them, look at it before you change its number here.
 */
const MAY_NAME_GIT: Record<string, [places: number, why: string]> = {
  'git/ask.ts': [1, 'the one way to ask: it switches off every program that a config names'],
  'git/worktree.ts': [1, 'runs the programs that fill a worktree with files, in the sandbox'],
  'git/checkpoints.ts': [6, 'the checkpoint store, a repository of its own that no command in the sandbox can write'],
  'telemetry/housekeeping.ts': [1, 'packs that store'],
  'engine/workspace.ts': [1, 'clones a repository, before there is a project'],
  'doctor/system.ts': [1, 'asks for the version of git, in no repository'],
  'tools/classify.ts': [4, 'reads the words of a command and starts nothing'],
  'tools/sensitive.ts': [1, 'looks for a folder of this name, ~/.config/git'],
  'settings.ts': [1, 'lists the tools whose second word is a subcommand, for "always allow"'],
};

/** `git`, by its name or by a path, with or without its words after it. */
const isGit = (text: string) => /^(?:\/\S*\/)?git(?:\s|$)/.test(text);

/** What a piece of code writes out in quotes or backticks, up to the first part that it works out. */
function textOf(n: unknown): string {
  const e = n as ESTree.Expression | undefined;
  if (e?.type === 'Literal' && typeof e.value === 'string') return e.value;
  return e?.type === 'TemplateLiteral' ? (e.quasis[0]?.value.cooked ?? '') : '';
}

/** The functions that take a whole line for a shell, where `git status` is a start as well. */
const TAKES_A_LINE = /^(?:exec|execSync|spawnSandboxed|runShell)$/;

/**
 * Whether this piece of a file hands `git` over: as an argument (`execFile('git', …)`, a helper's `run(cwd, 'git', …)`),
 * first in a list (`[...words, 'git', …]`), as a line for `sh -c`, or under a name (`const GIT = '/usr/bin/git'`).
 */
function namesGit(n: ESTree.Node): boolean {
  switch (n.type) {
    case 'CallExpression': {
      const name = n.callee.type === 'Identifier' ? n.callee.name : '';
      if (TAKES_A_LINE.test(name) && isGit(textOf(n.arguments[0]))) return true;
      return n.arguments.some((a) => isGit(textOf(a)) && !/\s/.test(textOf(a)));
    }
    case 'ArrayExpression': {
      const texts = n.elements.filter((e) => e?.type !== 'SpreadElement').map(textOf);
      if (texts.includes('-c') && texts.some(isGit)) return true;
      return isGit(texts[0] ?? '') && !/\s/.test(texts[0]!) && n.elements.length > 1;
    }
    case 'VariableDeclarator':
      return isGit(textOf(n.init)) && !/\s/.test(textOf(n.init));
    default:
      return false;
  }
}

function eachNode(value: unknown, see: (n: ESTree.Node) => void): void {
  if (typeof value !== 'object' || value === null) return;
  if ('type' in value) see(value as ESTree.Node);
  for (const inside of Object.values(value)) eachNode(inside, see);
}

/** In how many places the file hands `git` over. Read with a parser, so that a comment doesn't count. */
function placesOfGit(file: string, text: string): number {
  const { program, errors } = parseSync(file, text);
  if (errors.length) throw new Error(`${file} can't be parsed: ${errors[0].message}`);
  let places = 0;
  eachNode(program, (n) => {
    if (namesGit(n)) places++;
  });
  return places;
}

describe('starting git', () => {
  it('is left to the files that are listed here with their reason', () => {
    const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
    const places = sources.map((f) => [f, placesOfGit(f, readFileSync(join(SRC, f), 'utf8'))] as const);
    const allowed = Object.entries(MAY_NAME_GIT).map(([f, [count]]) => [f, count]);
    expect(Object.fromEntries(places.filter(([, count]) => count))).toEqual(Object.fromEntries(allowed));
  });

  it.each([
    "execFileSync('git', ['status'], { cwd })",
    "const out = sh(cwd, 'git', ['status'])",
    "await run('/usr/bin/git', args)",
    "spawn(words[0], [...words, 'git', 'status'])",
    "const GIT = 'git'",
    "execSync('git status --short')",
    "spawn('/bin/sh', ['-c', 'git status'])",
    'spawnSandboxed(`git status -- ${file}`, { cwd })',
  ])('is seen in %s', (code) => {
    expect(placesOfGit('a.ts', code)).toBeGreaterThan(0);
  });

  it.each(["// execFileSync('git')", "note('git could not clone it')", "askGitSync(cwd, ['status'])", "x === 'git'"])(
    'is not seen in %s',
    (code) => {
      expect(placesOfGit('a.ts', code)).toBe(0);
    },
  );
});
