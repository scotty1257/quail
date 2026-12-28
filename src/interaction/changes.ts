import type { FileHistory } from '../agent/filehistory';
import { askGit } from '../git/ask';
import { filteredPaths, LIST_INDEX, LIST_SETTINGS, submodulesIn, unseenClauses } from '../git/snapshot';
import { tailText } from '../util/text';

/**
 * What changed in a conversation's folder, for /diff and the page's Changes pane (session.diff). One reader for both,
 * so the terminal and the pane always agree on what "this session" and "the last turn" cover.
 */

/** What to compare against: the conversation's first checkpoint, its last one, or git's HEAD. */
export type ChangesScope = 'session' | 'turn' | 'git';

/** What readChanges needs of a session: its folder and its checkpoints. */
export interface ChangesSource {
  cwd: string;
  history: Pick<FileHistory, 'checkpoints' | 'diffSince'>;
}

/**
 * The changes found. `heading` is the sentence shown above them ("Changes this session"), or, when `patch` is empty,
 * the whole answer ("No changes this session", "Nothing to compare against: …").
 */
export interface Changes {
  heading: string;
  patch: string;
}

/**
 * The patch for `scope`. With no checkpoints (checkpoints off, or none taken yet) the session and turn scopes fall
 * back to git's working tree against HEAD, as `git` asks for outright. Throws when the checkpoints can't be read;
 * a folder git can't compare in is an answer, not a failure.
 */
export async function readChanges(s: ChangesSource, scope: ChangesScope): Promise<Changes> {
  const list = scope === 'git' ? [] : await s.history.checkpoints();
  const cp = scope === 'turn' ? list.at(-1) : list[0];
  if (cp) {
    const what = scope === 'turn' ? `since the start of “${cp.label}”` : 'this session';
    return described(await s.history.diffSince(cp), what);
  }
  const against = await againstHead(s.cwd);
  if (!against) {
    const heading =
      scope === 'git'
        ? 'Not a git repository (or no commits yet)'
        : 'Nothing to compare against: no checkpoints yet and this is not a git repository';
    return { heading, patch: '' };
  }
  const { patch, unseen } = against;
  const but = ['vs. HEAD', 'new untracked files are not shown', ...unseen].join('; ');
  return described(patch, `in the working tree (${but})`);
}

/**
 * git's patch of the working tree against HEAD, its last 400 kB, and what it does not show or can't tell, or undefined
 * where there are no files or no commit to compare. No program of the project makes it (src/git/ask.ts), so a file that
 * a filter or a diff driver would rewrite is in it as it is on disk. Of a submodule only another commit is.
 */
async function againstHead(cwd: string): Promise<{ patch: string; unseen: string[] } | undefined> {
  const signal = AbortSignal.timeout(20_000);
  const ask = (args: string[]) => askGit(cwd, args, { signal, maxBuffer: 256 * 1024 * 1024 });
  const isInside = await ask(['rev-parse', '--is-inside-work-tree']).catch(() => '');
  const commit = await ask(['rev-parse', '--verify', '--quiet', 'HEAD']).catch(() => '');
  if (isInside.trim() !== 'true' || !commit) return undefined;
  try {
    const patch = tailText(await ask([...DIFF, '--no-color', '--no-textconv', '--find-renames', 'HEAD']), 400_000);
    const submodules = submodulesIn(cwd, await ask(LIST_INDEX));
    const patterns = patch ? filteredPaths(await ask(LIST_SETTINGS)) : [];
    const differs = patterns.length ? await ask([...DIFF, '--name-only', '-z', '--', ...patterns]) : '';
    return { patch, unseen: unseenClauses({ filtered: differs.split('\0').filter(Boolean), submodules }) };
  } catch {
    throw new Error('the files could not be compared (git diff failed or took too long)');
  }
}

const DIFF = ['diff', '--no-ext-diff', '--ignore-submodules=dirty'];

/** A patch headed by what it covers; a blank one is no patch, and its heading says so. */
function described(patch: string, what: string): Changes {
  if (!patch.trim()) return { heading: `No changes ${what}`, patch: '' };
  return { heading: `Changes ${what}`, patch };
}

/** The line that starts each file's part of a git patch. */
const FILE_START = 'diff --git ';

/**
 * `patch` cut to at most `maxBytes` UTF-8 bytes, for a reply that has to fit in one frame. The cut falls after the
 * last whole file that fits, so no file is shown half-changed; when even the first file is too big, it falls at the
 * last whole line that fits. `truncated` says whether anything was cut.
 */
export function fitPatch(patch: string, maxBytes: number): { patch: string; truncated: boolean } {
  if (Buffer.byteLength(patch, 'utf8') <= maxBytes) return { patch, truncated: false };
  let used = 0;
  let lastFileEnd = 0;
  let lastLineEnd = 0;
  for (let at = 0; at < patch.length; ) {
    const newline = patch.indexOf('\n', at);
    const end = newline === -1 ? patch.length : newline + 1;
    const line = patch.slice(at, end);
    if (line.startsWith(FILE_START)) lastFileEnd = at;
    used += Buffer.byteLength(line, 'utf8');
    if (used > maxBytes) break;
    lastLineEnd = end;
    at = end;
  }
  return { patch: patch.slice(0, lastFileEnd > 0 ? lastFileEnd : lastLineEnd), truncated: true };
}
