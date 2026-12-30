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
  'sandbox.ts': [1, 'names the ~/.config/git folder to keep it readable; starts nothing'],
  'tools/sandboxdenial.ts': [1, 'a table of what programs print when they fail, git among them; starts nothing'],
  'git/program.ts': [1, 'looks up where git is, in the folders that no command may write'],
  'git/readingstart.ts': [1, 'shell code that runs in the sandbox of the command that it goes before'],
  'tools/classify.ts': [5, 'reads the words of a command and starts nothing'],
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

/** Shell code that takes what git answers: `x=$(git config …)`, also with variables for it. */
const ASKS_IN_SHELL = /\$\(\s*(?:\w+=\S*\s+)*(?:\/\S*\/)?git\s/;

/**
 * Whether this piece of a file hands `git` over: as an argument (`execFile('git', …)`, a helper's `run(cwd, 'git', …)`),
 * first in a list (`[...words, 'git', …]`), as a line for `sh -c`, in shell code that asks it, or under a name
 * (`const GIT = '/usr/bin/git'`).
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
    case 'Literal':
      return typeof n.value === 'string' && ASKS_IN_SHELL.test(n.value);
    case 'TemplateElement':
      return ASKS_IN_SHELL.test(n.value.cooked ?? '');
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
    "const CODE = ['set -f', 'said=$(LC_ALL=C git -C \"$1\" config --list)'].join('\\n')",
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

/** The functions that start a program but don't come from node:child_process: quail's own, and that of node-pty. */
const OTHER_STARTERS = ['spawnGuarded', 'spawn'];

/** What a file calls the functions that start a program: those of node:child_process, also under a name of its own. */
function startersIn(program: ESTree.Program): { names: Set<string>; isStarting: boolean } {
  const names = new Set(OTHER_STARTERS);
  let isStarting = false;
  eachNode(program, (n) => {
    if (n.type === 'ImportDeclaration' && /^(?:node:)?child_process$/.test(n.source.value)) {
      isStarting = true;
      for (const s of n.specifiers) names.add(s.local.name);
    }
    // `const run = promisify(execFile)`
    if (n.type !== 'VariableDeclarator' || n.id.type !== 'Identifier') return;
    if (isMadeOf(n.init, names)) names.add(n.id.name);
  });
  return { names, isStarting };
}

/** Whether it is a call that gets a starter to make another of it, as promisify does. */
const isMadeOf = (n: unknown, starters: Set<string>): boolean => {
  const [first] = (n as ESTree.Node | null)?.type === 'CallExpression' ? (n as ESTree.CallExpression).arguments : [];
  return first?.type === 'Identifier' && starters.has(first.name);
};

/** Whether what is called starts a program: `spawn`, `child_process.spawn`, `(o.spawn ?? nodeSpawn)`. */
function isStarter(callee: ESTree.Node, starters: Set<string>): boolean {
  const e = plain(callee);
  switch (e.type) {
    case 'Identifier':
      return starters.has(e.name);
    case 'MemberExpression':
      return e.object.type === 'Identifier' && starters.has(e.object.name);
    case 'LogicalExpression':
      return isStarter(e.left, starters) || isStarter(e.right, starters);
    case 'ConditionalExpression':
      return isStarter(e.consequent, starters) || isStarter(e.alternate, starters);
    default:
      return isMadeOf(e, starters);
  }
}

/** An expression without what only TypeScript or a reader needs around it: `file!`, `(file)`, `file as string`. */
function plain(n: ESTree.Node): ESTree.Node {
  const isWrapped =
    n.type === 'TSNonNullExpression' || n.type === 'ParenthesizedExpression' || n.type === 'TSAsExpression';
  return isWrapped ? plain(n.expression) : n;
}

/** A program by its bare name, for the system to look up on PATH. */
const isBareName = (n: unknown): boolean => /^[\w.+-]+$/.test(textOf(n));

/**
 * The bare names that a file starts programs by: first for a function that starts one (`spawn('ps', args)`), or before
 * the list of its words, for a helper (`runTests(dir, 'node', ['--test'])`) or in a pair (`['pbcopy', []]`).
 */
function bareStartsIn(file: string, text: string): string[] {
  const program = parsed(file, text);
  const { names, isStarting } = startersIn(program);
  const found: string[] = [];
  eachNode(program, (n) => {
    const isCall = n.type === 'CallExpression';
    const list: unknown[] = isCall ? n.arguments : n.type === 'ArrayExpression' ? n.elements : [];
    const isStart = isCall && isStarter(n.callee, names);
    // In a file that starts nothing itself, a list after a word is about something else.
    const isWords = (next: unknown) => isStarting && (next as ESTree.Node | undefined)?.type === 'ArrayExpression';
    list.forEach((item, i) => {
      if (isBareName(item) && ((isStart && i === 0) || isWords(list[i + 1]))) found.push(textOf(item));
    });
  });
  return found;
}

/** The functions that give the path of a program that no command can have left there. */
const FINDERS = ['trustedProgram', 'installedProgram', 'gitProgram', 'osascriptBin'];

/** What each name in a file stands for, wherever it is set; undefined for what comes from outside, as a parameter. */
function meaningsIn(program: ESTree.Program): Map<string, (ESTree.Node | undefined)[]> {
  const meanings = new Map<string, (ESTree.Node | undefined)[]>();
  const add = (name: string, meaning?: ESTree.Node) => meanings.set(name, [...(meanings.get(name) ?? []), meaning]);
  const addAll = (pattern: unknown) =>
    eachNode(pattern, (n) => {
      if (n.type === 'Identifier') add(n.name);
    });
  eachNode(program, (n) => {
    if (n.type === 'VariableDeclarator') {
      if (n.id.type !== 'Identifier') addAll(n.id);
      else if (n.init) add(n.id.name, n.init);
    }
    if (n.type === 'AssignmentExpression') {
      if (n.left.type === 'Identifier') add(n.left.name, n.right);
      else if (n.left.type !== 'MemberExpression') addAll(n.left);
    }
    if ('params' in n) addAll(n.params);
  });
  return meanings;
}

/**
 * In how many places a file starts a program that is not in plain view one that no command can have left: by a full path
 * that is written out, or by what one of the FINDERS gives, also under a name that stands for nothing else in the file.
 */
function openStartsIn(file: string, text: string): number {
  const program = parsed(file, text);
  const { names } = startersIn(program);
  const meanings = meaningsIn(program);
  const isClosed = (n: ESTree.Node | undefined, on: string[] = []): boolean => {
    if (!n) return false;
    const e = plain(n);
    if (textOf(e)) return textOf(e).startsWith('/');
    if (e.type === 'CallExpression') return e.callee.type === 'Identifier' && FINDERS.includes(e.callee.name);
    if (e.type === 'LogicalExpression') return isClosed(e.left, on) && isClosed(e.right, on);
    if (e.type === 'ConditionalExpression') return isClosed(e.consequent, on) && isClosed(e.alternate, on);
    if (e.type !== 'Identifier' || on.includes(e.name)) return false;
    // `cond ? osascriptBin() : undefined`: no program at all.
    if (e.name === 'undefined') return true;
    const means = meanings.get(e.name) ?? [];
    return means.length > 0 && means.every((m) => isClosed(m, [...on, e.name]));
  };
  let places = 0;
  eachNode(program, (n) => {
    if (n.type === 'CallExpression' && isStarter(n.callee, names) && !isClosed(n.arguments[0])) places++;
  });
  return places;
}

/** The files that start what they are given, and where that comes from. Look at another place before you add it here. */
const MAY_START_WHAT_IT_GETS: Record<string, Allowed> = {
  src: {
    'browser/chrome.ts': [
      1,
      "Chrome as chromeBin finds it (QUAIL_CHROME_BIN or an Applications folder), on a profile of quail's own",
    ],
    'eval/task.ts': [1, 'a test run: a program that trustedProgram found, or what clang++ just built in the folder'],
    'git/ask.ts': [2, 'the sandbox, or the git of gitProgram'],
    'git/checkpoints.ts': [4, 'the git of gitProgram, by storeCommand in git/store.ts'],
    'git/worktree.ts': [2, 'the sandbox; without one, /bin/sh or the git of gitProgram'],
    'images/serverprocess.ts': [1, 'the full path that the owner wrote as [images] server (wholePath)'],
    'lsp/client.ts': [1, 'the sandbox; without one, a language server may do what a command may'],
    'mcp/stdio.ts': [1, 'an MCP server that the owner configured'],
    'models/llamastart.ts': [1, 'the llama-server that installedProgram found'],
    'models/ollamastart.ts': [1, 'the ollama that installedProgram found, or that of the app'],
    'models/providerstart.ts': [1, 'the full path that the owner wrote as [providers] start'],
    'sandbox.ts': [
      3,
      'spawnGuarded, for the places that are looked at here; the sandbox, or without one $SHELL for a command and /bin/rm for what it leaves',
    ],
    'schedule/launchd.ts': [1, '/bin/launchctl, or what a test puts in its place'],
    'screen/index.ts': [1, '/usr/bin/swiftc, or the helper that it built in the data folder'],
    'util/editor.ts': [1, 'the editor that the owner chose, or the vi that installedProgram found'],
    'voice/dictate.ts': [2, 'what installedProgram found, or the path that the owner wrote as [voice] whisper'],
    'voice/index.ts': [2, 'the player that installedProgram found, or osascriptBin'],
    'voice/tts.ts': [1, 'the sandbox; there is none on Linux, where this voice does not run'],
  },
  electron: {
    'shellenv.ts': [1, "the owner's login shell"],
    'terminal.ts': [1, "the owner's login shell, by its full path"],
  },
};

/** Every source file of a folder with what `look` finds in it, but for those where it finds nothing. */
function found<T>(name: string, look: (file: string, text: string) => T, isNothing: (t: T) => boolean) {
  const folder = join(SRC, '..', name);
  const all = sourcesIn(folder).map((f) => [f, look(f, readFileSync(join(folder, f), 'utf8'))] as const);
  return Object.fromEntries(all.filter(([, it]) => !isNothing(it)));
}

describe('starting any other program', () => {
  // One of macOS has its full path, and one that is installed the path that trustedProgram or installedProgram gives.
  it.each(['src', 'electron'])(
    'is never by its bare name in %s, as PATH may lead to one that a command left',
    (name) => {
      expect(found(name, bareStartsIn, (names) => !names.length)).toEqual({});
    },
  );

  // A name can come out of a table or a variable too, where it doesn't show.
  it.each(['src', 'electron'])(
    'is in %s by a path that shows where it starts, or the file is listed here with its reason',
    (name) => {
      const counts = Object.entries(MAY_START_WHAT_IT_GETS[name]!).map(([f, [count]]) => [f, count]);
      expect(found(name, openStartsIn, (count) => !count)).toEqual(Object.fromEntries(counts));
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
    ["(o.spawn ?? spawn)('server', args)", 'server'],
  ])('is seen in %s', (code, name) => {
    expect(bareStartsIn('a.ts', IMPORT + code)).toEqual([name]);
  });

  it('is seen in a file that has only a function of quail or of node-pty to start one', () => {
    expect(bareStartsIn('a.ts', "spawnGuarded('server', args, o); spawn('zsh', args, o)")).toEqual(['server', 'zsh']);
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

  it.each([
    "spawn('rg', args)",
    "spawnSync('rg --files', { shell: true })",
    "const RG = 'rg'; spawn(RG, args)",
    "const TOOLS = { py: ['python3', '-c'] }; const [cmd, ...args] = TOOLS[kind]; spawnSync(cmd, args)",
    'spawnSync(TOOLS[kind][0], args)',
    "const rg = trustedProgram('rg', cwd) ?? 'rg'; spawn(rg, args)",
    "let rg = installedProgram('rg'); rg = 'rg'; spawn(rg, args)",
    'const start2 = (program) => spawn(program, args)',
    "const rg = '/usr/bin/rg'; const search = (rg) => spawn(rg, args)",
    'spawn(this.plan.python, args)',
    '(o.spawn ?? spawn)(bin, args)',
    'promisify(execFile)(bin, args)',
    "import * as cp from 'node:child_process'; cp.spawn(bin, args)",
  ])('does not show where it starts in %s', (code) => {
    expect(openStartsIn('a.ts', IMPORT + code)).toBe(1);
  });

  it.each([
    "spawn('/bin/ps', args)",
    "spawn(trustedProgram('rg', cwd), args)",
    "const SH = '/bin/sh'; spawn(SH, args)",
    "const python = installedProgram('python3') ?? '/usr/bin/python3'; if (python) spawnSync(python, args)",
    'const bin = mac ? osascriptBin() : undefined; if (bin) spawn(bin!, args)',
    "const pids = spawnSync('/usr/bin/pgrep', args).stdout.trim()",
    'const run = promisify(execFile)',
  ])('shows where it starts in %s', (code) => {
    expect(openStartsIn('a.ts', IMPORT + code)).toBe(0);
  });
});
