/**
 * The Changes pane's logic that needs no React: which conversations show it, and the patch the engine sends
 * (session.diff) read into files and numbered lines. Both the Quail app and quail web have the pane: the patch comes
 * from the engine, so it needs nothing from the app's bridge.
 */

/** What the pane compares against: the conversation's first checkpoint, or the start of its last turn. */
export type DiffScope = 'session' | 'turn';

const open = new Set<string>();
const listeners = new Set<() => void>();

/** Whether a conversation shows its changes. Remembered for the page's life, not across reloads. */
export function diffOpen(sessionId: string): boolean {
  return open.has(sessionId);
}

/** Shows or hides a conversation's changes (View ▸ Changes, the corner's button) and returns whether they show. */
export function toggleDiff(sessionId: string): boolean {
  setDiffOpen(sessionId, !open.has(sessionId));
  return open.has(sessionId);
}

export function setDiffOpen(sessionId: string, shown: boolean): void {
  if (shown === open.has(sessionId)) return;
  if (shown) open.add(sessionId);
  else {
    open.delete(sessionId);
    // A pane closed before it found the file it was asked for must not jump to it the next time it opens.
    asked.delete(sessionId);
  }
  tell();
}

const tell = () => {
  for (const fn of [...listeners]) fn();
};

/**
 * A file the Changes pane is asked to show (a change chip under a turn's steps): its path as the tool named it, and
 * the scope that holds the turn's change. `seq` tells a second ask for the same file from the first.
 */
export interface DiffFocus {
  path: string;
  scope: DiffScope;
  seq: number;
}

const asked = new Map<string, DiffFocus>();
let asks = 0;

/** Opens a conversation's changes at one file, in `scope` (see DiffFocus); the pane scrolls to it once it has read. */
export function showDiffFile(sessionId: string, path: string, scope: DiffScope): void {
  asks += 1;
  asked.set(sessionId, { path, scope, seq: asks });
  if (open.has(sessionId)) tell();
  else setDiffOpen(sessionId, true);
}

/** The file a conversation's pane is asked to show, until it has shown it. */
export const diffFocus = (sessionId: string): DiffFocus | undefined => asked.get(sessionId);

/** The pane has shown the file of ask `seq` (a later ask stays). */
export function diffFocusShown(sessionId: string, seq: number): void {
  if (asked.get(sessionId)?.seq !== seq) return;
  asked.delete(sessionId);
  tell();
}

/**
 * Which of a patch's paths is the file asked for: the same path, else the one that shares the most whole parts of its
 * end with it, where one ends with the other after a slash. Checkpoints name a file from the conversation's folder and
 * git from the top of its repository, which can be above it; the engine names it from the folder it was started in,
 * which can be above it too. A path still in full or from the home folder (see inFolder) is outside the project, and
 * matches nothing: its name alone would find a project file of the same name.
 */
export function matchDiffPath(paths: readonly string[], wanted: string): string | undefined {
  if (paths.includes(wanted)) return wanted;
  if (wanted.startsWith('/') || wanted.startsWith('~/')) return undefined;
  let best: string | undefined;
  let shared = 0;
  for (const p of paths) {
    const parts = sharedEnd(p, wanted);
    if (parts > shared) [best, shared] = [p, parts];
  }
  return best;
}

/** How many parts the shorter path has, when the longer one ends with all of it after a slash; else 0. */
function sharedEnd(a: string, b: string): number {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  return long.endsWith(`/${short}`) ? short.split('/').length : 0;
}

/**
 * A changed file's path from the conversation's `folder`, when the engine named it in full or from the home folder
 * (src/tools/sensitive.ts's displayPath does for a file outside the folder the engine started in); else the path as it
 * is. The page doesn't know the home folder, so `~/app/a.ts` is taken as in `/home/me/app` when the folder ends in the
 * parts after the `~`, the most of them that do.
 */
export function inFolder(path: string, folder: string | undefined): string {
  if (!folder) return path;
  const root = folder.replace(/\/+$/, '');
  if (path.startsWith(`${root}/`)) return path.slice(root.length + 1);
  if (!path.startsWith('~/')) return path;
  const parts = path.slice(2).split('/');
  for (let at = parts.length - 1; at > 0; at--) {
    if (root.endsWith(`/${parts.slice(0, at).join('/')}`)) return parts.slice(at).join('/');
  }
  return path;
}

/** Calls `fn` when any conversation's changes are shown or hidden; returns the way to stop. */
export function subscribeDiff(fn: () => void): () => void {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

/**
 * One line of a file's changes. A hunk's `@@` header keeps its whole text and has no numbers; the others lose their
 * `+`, `-` or space and carry the line's number in the old file (`oldNo`), the new one (`newNo`) or both.
 */
export interface DiffLine {
  kind: 'hunk' | 'add' | 'del' | 'context';
  text: string;
  oldNo?: number;
  newNo?: number;
}

/** How a file changed. A binary file says only that it changed, whether it was added, deleted or edited. */
export type DiffStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'binary';

/** One file's part of the patch: where it is now, where it was when renamed, and its lines. */
export interface DiffFile {
  path: string;
  oldPath?: string;
  status: DiffStatus;
  added: number;
  removed: number;
  lines: DiffLine[];
}

/**
 * The files in a git patch (`git diff`), in order. Each part starts at a `diff --git` line; the header after it says
 * whether the file was added, deleted, renamed or binary, and each hunk's `@@ -a,b +c,d @@` sets where its numbering
 * starts. Git's `\ No newline at end of file` is left out: it says nothing about the code a reader needs here. A
 * patch cut short (session.diff's `truncated`) reads as far as it goes.
 */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];
  let file: DiffFile | undefined;
  let inHunk = false;
  let oldNo = 0;
  let newNo = 0;
  const text = patch.endsWith('\n') ? patch.slice(0, -1) : patch;
  if (!text) return files;
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      file = {
        path: gitHeaderPath(line.slice('diff --git '.length)),
        status: 'modified',
        added: 0,
        removed: 0,
        lines: [],
      };
      files.push(file);
      inHunk = false;
      continue;
    }
    if (!file) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      inHunk = true;
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      file.lines.push({ kind: 'hunk', text: line });
      continue;
    }
    if (!inHunk) {
      readHeaderLine(file, line);
      continue;
    }
    const sign = line[0];
    const body = line.slice(1);
    if (sign === '+') {
      file.lines.push({ kind: 'add', text: body, newNo: newNo++ });
      file.added += 1;
    } else if (sign === '-') {
      file.lines.push({ kind: 'del', text: body, oldNo: oldNo++ });
      file.removed += 1;
    } else if (sign === ' ' || line === '') {
      // An empty line is a context line whose space an editor or a mail client trimmed.
      file.lines.push({ kind: 'context', text: body, oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return files;
}

/** What a header line (between `diff --git` and the first hunk) says about its file. */
function readHeaderLine(file: DiffFile, line: string): void {
  const renamed = /^rename (from|to) (.*)$/.exec(line);
  if (renamed?.[1] === 'from') {
    file.oldPath = unquote(renamed[2]);
    setStatus(file, 'renamed');
  } else if (renamed) file.path = unquote(renamed[2]);
  else if (line.startsWith('new file mode')) setStatus(file, 'added');
  else if (line.startsWith('deleted file mode')) setStatus(file, 'deleted');
  else if (line.startsWith('Binary files ') || line === 'GIT binary patch') file.status = 'binary';
  else if (line.startsWith('+++ ') && line !== '+++ /dev/null') file.path = sidePath(line.slice(4), 'b/');
  else if (line === '--- /dev/null') setStatus(file, 'added');
  else if (line === '+++ /dev/null') setStatus(file, 'deleted');
}

/** Binary is the one status a later header line can't take back. */
function setStatus(file: DiffFile, status: DiffStatus): void {
  if (file.status !== 'binary') file.status = status;
}

/**
 * The new path from what follows `diff --git `: `a/P b/P` for any file that kept its name (spaces and all), else
 * the part after ` b/`. A rename's or a `+++` line's later header puts the exact path back.
 */
function gitHeaderPath(rest: string): string {
  if (rest.startsWith('"')) {
    const quoted = /^"(?:[^"\\]|\\.)*" (.*)$/.exec(rest);
    return quoted ? sidePath(quoted[1], 'b/') : rest;
  }
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.slice(0, half) === `a/${rest.slice(half + 3)}` && rest[half] === ' ') {
    return rest.slice(half + 3);
  }
  const b = rest.lastIndexOf(' b/');
  return b === -1 ? rest : rest.slice(b + 3);
}

/** A path as git writes it on one side (`b/src/a.ts`, or quoted), without its side's prefix. */
function sidePath(written: string, prefix: string): string {
  const path = unquote(written.replace(/\t$/, ''));
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/**
 * A path git quoted because it holds a quote, a backslash, a control character or (with core.quotePath, the default)
 * a byte over 0x7f: C escapes, with each such byte as three octal digits, decoded back to UTF-8. Unquoted paths are
 * returned as they are.
 */
function unquote(path: string): string {
  if (!(path.startsWith('"') && path.endsWith('"') && path.length >= 2)) return path;
  const bytes: number[] = [];
  const named: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const inner = path.slice(1, -1);
  const encoder = new TextEncoder();
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== '\\') {
      bytes.push(...encoder.encode(c));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else {
      const next = inner[i + 1] ?? '';
      bytes.push(named[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}
