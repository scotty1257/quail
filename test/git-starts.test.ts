import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ESTree, parseSync } from 'vite'; // comes with vitest, which runs on it
import { describe, expect, it } from 'vitest';

/*
 * A command in the sandbox can write the project's .git, and git starts the programs that are named there. So quail asks
 * git about a project only through src/git/ask.ts, which switches them off. A command can also put a `git` of its own
 * in a folder that is on PATH, so quail starts git by the path that gitProgram gives, never by its name. This keeps it
 * so.
 */

const SRC = join(__dirname, '..', 'src');

/** Files, in how many places they do something, and why they may. */
type Allowed = Record<string, [places: number, why: string]>;

/** The files that start git. With another place in one of them, look at it before you change its number here. */
const MAY_START_GIT: Allowed = {
  'git/ask.ts': [1, 'the one way to ask: it switches off every program that a config names'],
  'git/worktree.ts': [1, 'runs the programs that fill a worktree with files, in the sandbox'],
  'git/store.ts': [2, 'the checkpoint store: a git that git starts there is a stand-in, but for the one that packs it'],
  'engine/workspace.ts': [1, 'clones a repository, before there is a project'],
  'doctor/system.ts': [1, 'asks for the version of git, in no repository'],
};

/** The files that hand `git` over by its name as the program to start, or look as if they did. */
const MAY_NAME_GIT: Allowed = {
  'git/program.ts': [1, 'looks up where git is, in the folders that no command may write'],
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

/** Whether this piece of a file asks for the git to start. */
const callsForGit = (n: ESTree.Node): boolean =>
  n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'gitProgram';

/** In how many places the file does what `isPlace` looks for. Read with a parser, so that a comment doesn't count. */
function placesIn(file: string, text: string, isPlace: (n: ESTree.Node) => boolean): number {
  let places = 0;
  eachNode(parsed(file, text), (n) => {
    if (isPlace(n)) places++;
  });
  return places;
}

function parsed(file: string, text: string): ESTree.Program {
  const { program, errors } = parseSync(file, text);
  if (errors.length) throw new Error(`${file} can't be parsed: ${errors[0].message}`);
  return program;
}

/** The source files in a folder. */
const sourcesIn = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));

describe('starting git', () => {
  it.each([
    ['by the path that gitProgram gives', callsForGit, MAY_START_GIT],
    ['by its name', namesGit, MAY_NAME_GIT],
  ])('%s is left to the files that are listed here with their reason', (_, isPlace, allowed) => {
    const places = sourcesIn(SRC).map((f) => [f, placesIn(f, readFileSync(join(SRC, f), 'utf8'), isPlace)] as const);
    const counts = Object.entries(allowed).map(([f, [count]]) => [f, count]);
    expect(Object.fromEntries(places.filter(([, count]) => count))).toEqual(Object.fromEntries(counts));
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
    expect(placesIn('a.ts', code, namesGit)).toBeGreaterThan(0);
  });

  it.each(["// execFileSync('git')", "note('git could not clone it')", "askGitSync(cwd, ['status'])", "x === 'git'"])(
    'is not seen in %s',
    (code) => {
      expect(placesIn('a.ts', code, namesGit)).toBe(0);
    },
  );
});

/** quail's own functions that take the name of a program and its words, besides those of node:child_process. */
const OWN_STARTERS = ['spawnGuarded', 'nodeSpawn'];

/** What the file calls the functions that start a program: those of node:child_process, also under a name of its own. */
function startersIn(program: ESTree.Program): Set<string> {
  const names = new Set(OWN_STARTERS);
  eachNode(program, (n) => {
    if (n.type === 'ImportDeclaration' && n.source.value === 'node:child_process')
      for (const s of n.specifiers) names.add(s.local.name);
    // `const run = promisify(execFile)`
    if (n.type !== 'VariableDeclarator' || n.id.type !== 'Identifier' || n.init?.type !== 'CallExpression') return;
    const [first] = n.init.arguments;
    if (first?.type === 'Identifier' && names.has(first.name)) names.add(n.id.name);
  });
  return names;
}

/** A program by its bare name, for the system to look up on PATH. */
const isBareName = (n: unknown): boolean => /^[\w.+-]+$/.test(textOf(n));

/**
 * The bare names that a file starts programs by: first for a function that starts one (`spawn('ps', args)`), or before
 * the list of its words, for a helper (`runTests(dir, 'node', ['--test'])`) or in a pair (`['pbcopy', []]`).
 */
function bareStartsIn(file: string, text: string): string[] {
  const program = parsed(file, text);
  const starters = startersIn(program);
  // Any other file starts nothing itself, and a list after a word is about something else there.
  const isStarting = starters.size > OWN_STARTERS.length;
  const found: string[] = [];
  eachNode(program, (n) => {
    const isCall = n.type === 'CallExpression';
    const list: unknown[] = isCall ? n.arguments : n.type === 'ArrayExpression' ? n.elements : [];
    const isStart = isCall && n.callee.type === 'Identifier' && starters.has(n.callee.name);
    const isWords = (next: unknown) => (next as ESTree.Node | undefined)?.type === 'ArrayExpression';
    list.forEach((item, i) => {
      if (isStarting && isBareName(item) && ((isStart && i === 0) || isWords(list[i + 1]))) found.push(textOf(item));
    });
  });
  return found;
}

describe('starting any other program', () => {
  // One of macOS has its full path, and one that is installed the path that trustedProgram or installedProgram gives.
  it.each(['src', 'electron'])(
    'is never by its bare name in %s, as PATH may lead to one that a command left',
    (name) => {
      const folder = join(SRC, '..', name);
      const places = sourcesIn(folder).map((f) => [f, bareStartsIn(f, readFileSync(join(folder, f), 'utf8'))] as const);
      expect(Object.fromEntries(places.filter(([, names]) => names.length))).toEqual({});
    },
  );

  const IMPORT = "import { execFile, spawn, spawn as start, spawnSync } from 'node:child_process';\n";
  it.each([
    ["spawn('rg', args, { cwd })", 'rg'],
    ["start('clang++', args)", 'clang++'],
    ['spawnSync(`python3`, args)', 'python3'],
    ["const run = promisify(execFile); run('defaults', words)", 'defaults'],
    ["const passes = runTests(dir, 'node', ['--test'])", 'node'],
    ["const cmd = mac ? ['pbcopy', []] : other", 'pbcopy'],
    ["spawnGuarded('server', args, o)", 'server'],
  ])('is seen in %s', (code, name) => {
    expect(bareStartsIn('a.ts', IMPORT + code)).toEqual([name]);
  });

  it.each([
    "spawn('/bin/ps', args)",
    "spawn(trustedProgram('rg', cwd), args)",
    'spawn(program, args)',
    "// spawn('rg', args)",
    "wait('exit', () => {})",
    "spawn('/bin/sh', ['-c', 'exit'])",
  ])('is not seen in %s', (code) => {
    expect(bareStartsIn('a.ts', IMPORT + code)).toEqual([]);
  });
});
