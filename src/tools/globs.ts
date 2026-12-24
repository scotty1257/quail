import { relative } from 'node:path';

/**
 * Reading the globs a model writes for grep and list_dir. A small model writes a list where one glob is meant, or a
 * glob from the wrong folder, and ripgrep then searches nothing and says only that nothing matched (#366).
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
