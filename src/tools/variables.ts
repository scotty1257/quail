/**
 * The variables a command line sets, and what a word that starts with one can turn into: `d=/etc; f=$d/hosts; cp a $f`
 * writes to /etc (#443, #527). Read from the words alone, so nothing is run, and what can't be told is left undefined
 * for the caller to treat as anything.
 */
import { homedir } from 'node:os';
import { loadsFile, type ShellLine } from './shellwords';

/** `NAME=value`, `NAME+=value` or `NAME[key]=value`. */
export const SETS = /^([A-Za-z_]\w*)(\[.*\])?(\+?)=(.*)$/s;

/** Builtins that store into a variable named by an argument, so they can set PATH (`echo b | read PATH`). */
export const STORING_BUILTINS = [
  ...['read', 'getopts', 'print', 'vared', 'zparseopts', 'sysread', 'zstat', 'strftime', 'zformat', 'zregexparse'],
  ...['mapfile', 'readarray'],
];

/** Builtins that store into a variable named by one of their words, or empty it. */
export const STORES = new Set([...STORING_BUILTINS, 'sysopen', 'zselect', 'wait', 'unset']);

/**
 * Whether `printf` is given `-v NAME` (alone, as `-vNAME`, or in a cluster), which stores its output in a variable.
 * Options end, in bash and zsh alike, at `--`, at a lone `-` and at the first word that doesn't start with `-` (the
 * format), so `printf -- "-v %s" x` and `printf '%s\n' -v` only print. Any option word with a `v` in it counts.
 */
export function setsVariable(argv: string[]): boolean {
  if (argv[0] !== 'printf') return false;
  for (const arg of argv.slice(1)) {
    if (arg === '--' || arg === '-' || !arg.startsWith('-')) return false;
    if (arg.includes('v')) return true;
  }
  return false;
}

/** The variable `printf -v NAME` or zsh's `print -v NAME` stores its output in, or undefined when it only prints. */
export function printsInto([program, ...args]: string[]): string | undefined {
  if (program !== 'print' && !setsVariable([program, ...args])) return;
  const at = args.findIndex((a) => /^-[A-Za-z]*v/.test(a));
  return at < 0 ? undefined : args[at].replace(/^-[A-Za-z]*?v/, '') || args[at + 1];
}

/** The first variable in a word, when it is a plain one, and what is around it: `$OUT/a`, `src/${OUT}`, `$1bin`. */
const PLAIN_VARIABLE = /^([^$`]*)\$(?:([A-Za-z_]\w*|[\d@*])|\{(\w+)\})(.*)$/s;

/** Whether a word starts with something the shell fills in, other than `$HOME`, so where it leads isn't written. */
const startsUnwritten = (word: string): boolean => /^[$`](?!HOME\b|\{HOME\})/.test(word);

/** Variables the shell sets by itself, and a function's own arguments (`$1`, `$@`). */
const SET_BY_SHELL =
  /^(?:\d+|[@*_]|argv|reply|match|mbegin|mend|oldpwd|optarg|optind|dirstack|funcname|funcstack|mapfile|pipestatus|coproc|bash|(?:bash|comp|zsh)_\w*)$/i;

/** Tables zsh fills in itself, with the folders on PATH and the programs in them. In bash they are ordinary names. */
const SET_BY_ZSH = /^(?:path|fpath|cdpath|manpath|module_path|commands|nameddirs|userdirs)$/;

/** Variables that lead to each other further than this (`a=$b; b=$a`), or to more words than this, can't be told. */
const MAX_STEPS = 8;
const MAX_WORDS = 64;
/** The most times a line's variables are filled in: each can have many values, which hold others with many more. */
const MAX_FILLED = 20_000;

/** Variables that can be several words, like the lists a line makes: in `out/$@` only the first is in out. */
const SEVERAL_WORDS = /^(?:[@*]|argv)$/;

/** Whether a command stores a list, or an entry of one: `read -a NAME`, zsh's `set -A NAME`, `mapfile NAME`. */
const storesList = ([program, ...args]: string[]) =>
  program === 'mapfile' ||
  program === 'readarray' ||
  (program === 'read' && args.some((a) => /^-[^-]*a/i.test(a))) ||
  (program === 'set' && args.some((a) => /^[-+]A/.test(a)));

/** A path with a `..` in it, which can lead out of the folder it is put after. */
const CLIMBS = /(?:^|\/)\.\.(?:\/|$)/;

/**
 * What a word can turn into once its variables are filled in, or undefined when its start can't be told, or when it can
 * turn into more than quail lists. A variable further on that can't be told stays as it is, like a glob does (`/etc/$x`).
 * In `src/$x` only a `..` leads out of src, so such an `x` also counts as each word of the line that has one. Where `x`
 * can be several words, all but the first stand on their own, so then each path elsewhere on the line counts as well.
 */
export type FillIn = (word: string) => string[] | undefined;

/**
 * How words are filled in on this line. A variable has every value the line gives it, wherever it does, so the order
 * and the branches don't matter. The value it has before the line counts too, since the shell fills in the words of
 * `OUT=out cp a $OUT/b` before it sets OUT: `$PWD` is `cwd`, `$HOME` the home folder, and others are in `environment`.
 * One that has none there is empty, and can't be told without an `environment`.
 */
export function fillsIn(line: ShellLine, cwd: string, environment?: NodeJS.ProcessEnv): FillIn {
  const { values, unknown, lists } = settings(line);
  // bash splits a value at its spaces, or at what IFS says: then at anything that is not part of a path.
  const apart = [values.has('ifs') || unknown.has('ifs') ? /[^\w./~${}-]+/ : /\s+/];
  const letters = [...(values.get('ifs') ?? [])].join('').replace(/[^\w.~]/g, '');
  if (letters) apart.push(new RegExp(`[${letters}]`)); // `IFS=x`
  const loadsMore = line.commands.some(({ argv }) => loadsFile(argv));
  const valuesOf = (name: string): Iterable<string> | undefined => {
    const key = name.toLowerCase();
    if (unknown.has(key) || SET_BY_SHELL.test(name)) return;
    const set = values.get(key);
    const before = name === 'HOME' ? homedir() : name === 'PWD' ? cwd : environment?.[name];
    if (set) return before === undefined ? set : [before, ...set];
    if (name === 'HOME' || name === 'PWD') return [before ?? ''];
    return loadsMore || !environment || SET_BY_ZSH.test(name) ? undefined : [before ?? ''];
  };
  let climbing: string[] = [];
  let elsewhere: string[] = [];
  let left = MAX_FILLED;
  const fillIn = (word: string, steps: number): string[] | undefined => {
    const [, before = '', bare, braced, rest = ''] = PLAIN_VARIABLE.exec(word) ?? [];
    const name = bare ?? braced;
    const isSeveral = name !== undefined && (SEVERAL_WORDS.test(name) || lists.has(name.toLowerCase()));
    const found = name === undefined || isSeveral ? undefined : valuesOf(name);
    if (!found && startsUnwritten(word)) return;
    const others = isSeveral ? elsewhere : [];
    if (!found && (name === undefined || !(climbing.length || others.length))) return [word];
    if (!steps || left-- <= 0) return;
    const words = new Set<string>(found ? [] : [word, ...others]);
    for (const value of found ?? climbing)
      for (const part of pieces(before, value, rest, apart)) {
        const filled = fillIn(part, steps - 1);
        if (!filled || words.size > MAX_WORDS) return;
        for (const one of filled) words.add(one);
      }
    return [...words];
  };
  if (lists.size || /\$(?:[@*{]|argv)/.test(line.texts[0])) {
    // A list's first word is read as a program (see settings), so one in a group counts too.
    const words = line.commands.flatMap(({ argv, nested }) => (nested ? argv : argv.slice(1)));
    elsewhere = [...new Set(words.flatMap((word) => fillIn(word, MAX_STEPS) ?? []))].filter((word) =>
      /^[/~]/.test(word),
    );
  }
  if (line.texts[0].includes('..')) {
    const words = line.commands.flatMap(({ argv }) => argv.flatMap((word) => fillIn(word, MAX_STEPS) ?? []));
    // Of `NAME=../x` and `--from=../x/$f` the path, as far as it is written.
    const paths = words.map((word) => word.slice(word.indexOf('=') + 1).replace(/[$`].*$/s, ''));
    climbing = [...new Set(paths.filter((path) => CLIMBS.test(path)))];
  }
  const filled = new Map<string, string[] | undefined>();
  return (word) => {
    if (!filled.has(word)) filled.set(word, fillIn(word, MAX_STEPS));
    return filled.get(word);
  };
}

/** The words a value makes of the one it stands in, whole and split: `FILES='a /etc/hosts'; touch $FILES`. */
function pieces(before: string, value: string, rest: string, apart: RegExp[]): Set<string> {
  const split = apart.flatMap((at) => {
    const parts = value.split(at);
    const last = parts.length - 1;
    return parts.map((part, i) => (i === 0 ? before : '') + part + (i === last ? rest : ''));
  });
  return new Set([before + value + rest, ...split.filter((word) => word !== '')]);
}

/**
 * What a line sets its variables to, by their names in lower case (the reader gives a command's first word that way,
 * and `for D in a b` is read as a command), those it gives a value that can't be read off it, and which are lists.
 */
function settings(line: ShellLine): { values: Map<string, Set<string>>; unknown: Set<string>; lists: Set<string> } {
  const values = new Map<string, Set<string>>();
  const add = (name: string, more: string[]) => {
    const key = name.toLowerCase();
    const known = values.get(key) ?? new Set();
    for (const value of more) known.add(value);
    values.set(key, known);
  };
  const unknown = new Set<string>();
  const lists = new Set<string>();
  const loops = new Set(line.loopVariables.map((name) => name.toLowerCase()));
  const listed = new Set<string>();
  for (const { argv } of line.commands) {
    for (const word of argv) {
      const [, name, key, plus, value] = SETS.exec(word) ?? [];
      if (name === undefined) continue;
      if (key) lists.add(name.toLowerCase());
      if (key || plus) unknown.add(name.toLowerCase());
      else add(name, [value]);
    }
    const names = argv.slice(0, Math.max(0, argv.indexOf('in'))).map((name) => name.toLowerCase());
    if (names.length && names.every((name) => loops.has(name)))
      for (const name of names) {
        listed.add(name);
        add(name, argv.slice(names.length + 1));
      }
    const stores = argv[0] === 'print' ? printsInto(argv) !== undefined : STORES.has(argv[0]) || setsVariable(argv);
    // `read -r a b`, and zsh's `set -A name …`: any name in its words can be one it sets.
    if (stores || (argv[0] === 'set' && argv.length > 1))
      for (const [name] of argv
        .slice(1)
        .join(' ')
        .matchAll(/[A-Za-z_]\w*/g)) {
        unknown.add(name.toLowerCase());
        if (storesList(argv)) lists.add(name.toLowerCase());
      }
  }
  for (const name of loops) if (!listed.has(name)) unknown.add(name);
  // An array's words are read as a command of their own: `A=(a b)`.
  for (const [, name] of line.texts[0].matchAll(/\b([A-Za-z_]\w*)\+?=\(/g)) lists.add(name.toLowerCase());
  return { values, unknown, lists };
}
