import { basename, matchesGlob, relative } from 'node:path';

/**
 * Reading the globs and patterns a model writes for grep and list_dir. A small model writes a list where one glob is
 * meant, a glob from the wrong folder, or a pattern as another tool takes it, and ripgrep then finds nothing and says
 * only that (#366, #445).
 */

/** The pieces of `text` between its commas and bars; one inside brackets belongs to the glob ("*.{ts,tsx}"). */
function listItems(text: string): string[] {
  const items = [''];
  let depth = 0;
  for (const c of text) {
    if ('{[('.includes(c)) depth++;
    else if ('}])'.includes(c)) depth--;
    if (depth <= 0 && (c === ',' || c === '|')) items.push('');
    else items[items.length - 1] += c;
  }
  return items.map((item) => item.trim()).filter(Boolean);
}

/**
 * The globs `text` stands for: itself, and when it is a list ("*.ts,*.tsx", "*.ts|*.tsx", "*.ts *.tsx") each glob in
 * it. Itself stays in, since a file name can hold a comma; for the same reason a space splits only a run of globs.
 */
export function splitGlobs(text: string): string[] {
  const whole = text.trim();
  const parts = listItems(whole).flatMap((item) => {
    const words = item.split(/\s+/);
    return words.every((w) => w.includes('*')) ? words : [item];
  });
  return whole === '' || parts.length === 1 ? parts : [whole, ...parts];
}

/** The most patterns writtenOut gives. Nobody writes a glob that stands for more, and each one is checked. */
const WRITTEN_OUT_CAP = 200;

/**
 * Every pattern that `pattern` stands for once its braces are written out ("{a,b}/*" is "a/*" and "b/*"), for a check
 * of where each one leads. Undefined when they are too many to check.
 */
export function writtenOut(pattern: string): string[] | undefined {
  const done: string[] = [];
  const open = [pattern];
  for (let next = open.pop(); next !== undefined; next = open.pop()) {
    const braces = /\{([^{}]*)\}/.exec(next); // the innermost pair, so what is left has fewer
    if (!braces) done.push(next);
    else {
      const [before, after] = [next.slice(0, braces.index), next.slice(braces.index + braces[0].length)];
      open.push(...braces[1].split(',').map((choice) => before + choice + after));
    }
    if (done.length + open.length > WRITTEN_OUT_CAP) return undefined;
  }
  return done;
}

/** `path` as a glob that matches only itself: Next.js names folders "[id]". */
const literal = (path: string) => path.replace(/[*?[\]{}\\!]/g, '\\$&');

/** One glob as ripgrep takes it: from `root` when it is absolute, without "./", and ".ts" as the "*.ts" it means. */
function forRg(glob: string, root: string): string {
  const fromRoot = glob.startsWith(`${root}/`) ? glob.slice(root.length + 1) : glob.replace(/^(?:\.\/)+/, '');
  return /^\.\w+$/.test(fromRoot) ? `*${fromRoot}` : fromRoot;
}

/**
 * The --glob values for `glob` when ripgrep runs in `root` and searches `folder` in it. Ripgrep reads a glob with a
 * folder in it from where it runs, but a model that gives path "src" also writes "utils/*.ts" for src/utils, so such
 * a glob is given both ways. What to leave out goes last, since the last glob that matches a file wins.
 */
export function rgGlobs(glob: string, root: string, folder: string): string[] {
  const inFolder = literal(relative(root, folder));
  const globs = splitGlobs(glob).flatMap((part) => {
    const not = part.startsWith('!') ? '!' : '';
    const g = forRg(part.slice(not.length), root);
    const fromFolder = inFolder && g.includes('/') && !g.startsWith('**/');
    return fromFolder ? [not + g, `${not}${inFolder}/${g.replace(/^\//, '')}`] : [not + g];
  });
  const leavesOut = (g: string) => g.startsWith('!');
  return [...globs.filter((g) => !leavesOut(g)), ...globs.filter(leavesOut)];
}

/** Characters in brackets, or one after a backslash. In "[]a]" and "[!]a]" the first closing bracket is one of them. */
const ONE_CHARACTER = /\\.|\[[!^]?(\][^\]]*|[^\]]+)\]/gs;

/** What to do about a glob that ripgrep refuses, or undefined for one that it takes. */
export function globProblem(glob: string): string | undefined {
  if (isUnclosed(glob)) return 'Close every { and [ in it, as in "*.{ts,tsx}"';
  const ranges = [...glob.matchAll(ONE_CHARACTER)].flatMap(([, inside = '']) => [...inside.matchAll(/(.)-(.)/gs)]);
  if (ranges.some(([, low, high]) => low > high)) return 'Write a range from low to high, as in "[a-z]"';
  if (glob.replace(ONE_CHARACTER, '').endsWith('\\')) return 'Leave out the \\ at the end';
}

/** Whether a bracket or brace in `glob` has no partner. One after a backslash is plain text. */
function isUnclosed(glob: string): boolean {
  const rest = glob.replace(ONE_CHARACTER, '');
  let depth = 0;
  for (const c of rest) {
    if (c === '{') depth++;
    if (c === '}' && --depth < 0) return true;
  }
  return depth > 0 || rest.includes('[');
}

/** `glob` for Node, which takes a backslash for a slash: a character after one, plain text to ripgrep, as "[*]". */
const forNode = (glob: string) => glob.replace(/\\(.)/gs, (_, c: string) => ('*?[]{}'.includes(c) ? `[${c}]` : c));

/**
 * Whether `glob` matches `path` for ripgrep, whose wildcards match the dot of a hidden name too. Node's don't, so the
 * dots are also compared as an ordinary character.
 */
function isMatch(path: string, glob: string): boolean {
  const withoutDots = (s: string) => s.replaceAll('.', '\uE000');
  return matchesGlob(path, glob) || matchesGlob(withoutDots(path), withoutDots(glob));
}

/**
 * Whether ripgrep would search the file at `path`, from where it runs, with these --glob values: the last one that
 * matches decides, and a file that none matches is searched only when all of them say what to leave out. For the search
 * without ripgrep. As in .gitignore, a glob without a folder in it is a name at any depth, and one that leaves out a
 * folder leaves out all that is in it.
 */
export function matchesGlobs(globs: string[], path: string): boolean {
  const parts = path.split('/');
  const folders = parts.slice(1).map((_, i) => parts.slice(0, i + 1).join('/'));
  const isAt = (glob: string, at: string) =>
    isMatch(glob.includes('/') ? at : basename(at), forNode(glob).replace(/^\//, ''));
  const decides = globs.findLast((g) => {
    if (!g.startsWith('!')) return isAt(g, path);
    const glob = g.slice(1).replace(/\/$/, '');
    return folders.some((f) => isAt(glob, f)) || (!g.endsWith('/') && isAt(glob, path));
  });
  return decides === undefined ? globs.every((g) => g.startsWith('!')) : !decides.startsWith('!');
}

/**
 * The regex a pattern stands for when it is written as another tool takes it, or undefined for an ordinary one: in
 * quotes as in a shell, between slashes as in JavaScript (`/x/i`), or with grep's `\|` for "or", which is a plain bar
 * to ripgrep. Each of these is a valid regex too, for that very text, so it is only worth trying when that isn't there.
 */
export function patternMeant(pattern: string): string | undefined {
  let meant = /^(["'`])((?:(?!\1).)+)\1$/s.exec(pattern)?.[2] ?? pattern;
  // A slash inside is escaped in JavaScript, so "/usr/lib/" is a path.
  const [, body, flags = ''] = /^\/((?:[^/\\]|\\.)+)\/([gim]*)$/s.exec(meant) ?? [];
  if (body) meant = body.replaceAll('\\/', '/');
  const choices = meant.split(/(?<=(?:^|[^\\])(?:\\\\)*)\\\|/);
  // An empty choice matches every line: "a \|\| b" is a search for two bars.
  if (choices.every((c) => c.trim())) meant = choices.join('|');
  if (meant === pattern) return undefined;
  return flags.includes('i') ? `(?i)${meant}` : meant;
}
