import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { realRoot, within } from '../pathutil';
import { gitSays } from '../repo/project';
import { filtersIn } from './ask';
import { gitlinkPaths, nameList } from './checkpoints';

/**
 * What git says of a project's changes, and what it can't say when quail asks (src/git/ask.ts), so that no one is told
 * that a file has changed, or a folder has not, when nobody looked:
 * - Filters are off, so a file that one of them rewrites (git-lfs, git-crypt) is never the same as the committed one
 *   once git compares it. It does so when the file's time is not the one in the index, and when both were written in the
 *   same second: right after a clone or a switch of branches that is every such file.
 * - For the files in a submodule git would start another git in there, which goes by the submodule's own config.
 */
export interface Unseen {
  /** The files that a filter rewrites and that git therefore calls changed. */
  filtered: string[];
  /** The submodules that are checked out. */
  submodules: string[];
}

/** A clause for each kind of what git can't say. */
export function unseenClauses({ filtered, submodules }: Unseen): string[] {
  const kind = submodules.length === 1 ? 'the submodule' : 'the submodules';
  return [
    ...(filtered.length
      ? [`not known to have changed, as quail does not run their git filter: ${nameList(filtered)}`]
      : []),
    ...(submodules.length ? [`not looked at: changes inside ${kind} ${nameList(submodules)}`] : []),
  ];
}

/** The words to ask git for the names of all settings, for filteredPaths. */
export const LIST_SETTINGS = ['config', '--list', '--name-only', '-z'];

/**
 * The patterns for all files of the repository that a filter in these `settings` rewrites; none when there is no filter.
 * Where git's pattern has no form for the name of one, those for every file that is to have a filter at all.
 */
export function filteredPaths(settings: string): string[] {
  const names = filtersIn(settings);
  if (names.every((name) => /^[\w-]+$/.test(name))) return names.map((name) => `:(top,attr:filter=${name})`);
  return [':/', ':(top,exclude,attr:!filter)', ':(top,exclude,attr:-filter)'];
}

/** The words to ask git for all that the index holds, for submodulesIn. */
export const LIST_INDEX = ['ls-files', '--stage', '-z', '--', ':/'];

/** The submodules in this list of the index, as git gave it in `cwd`, that are checked out: others have no files. */
export const submodulesIn = (cwd: string, index: string): string[] =>
  gitlinkPaths(index).filter((path) => existsSync(join(cwd, path, '.git')));

/**
 * Branch and short status, sent with a turn whenever it changed (the system prompt stays cacheable). `changes` counts
 * what is known to have changed. Undefined outside a work tree.
 */
export function gitSnapshot(cwd: string): { branch: string; text: string; changes: number } | undefined {
  const [inside, gitDir] =
    gitSays(cwd, ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir'])?.split('\n') ?? [];
  if (inside !== 'true' || !gitDir) return;
  const says = (...args: string[]) => gitSays(cwd, args)?.trim();
  const branch = says('branch', '--show-current') || `(detached at ${says('rev-parse', '--short', 'HEAD') ?? ''})`;
  const seen = changesIn(cwd, ownIndex(cwd, gitDir));
  return { branch, changes: seen?.lines.length ?? 0, text: `branch: ${branch}\n${changesText(seen)}` };
}

/** The lines of `git status --short` that are certain, and the rest. */
interface Seen extends Unseen {
  lines: string[];
}

/**
 * The index, for git to store in which files it has compared, so that it doesn't compare them again at every turn.
 * Undefined when it is not in the project: a command can write a `.git` file that leads to any repository of the
 * owner's, and a filter must not get to write that one's index.
 */
function ownIndex(cwd: string, gitDir: string): string | undefined {
  const index = join(realRoot(gitDir), 'index');
  return within(realRoot(cwd), index) ? index : undefined;
}

/** Undefined when one of the questions failed or took too long. */
function changesIn(cwd: string, index: string | undefined): Seen | undefined {
  const status = gitSays(cwd, ['status', '--short', '--ignore-submodules=dirty'], { index });
  const held = gitSays(cwd, LIST_INDEX);
  if (status === undefined || held === undefined) return;
  const lines = status.split('\n').filter(Boolean);
  const submodules = submodulesIn(cwd, held);
  if (!lines.some(isChangedOnDisk)) return { lines, filtered: [], submodules };
  const settings = gitSays(cwd, LIST_SETTINGS);
  if (settings === undefined) return;
  const patterns = filteredPaths(settings);
  const files = patterns.length ? gitSays(cwd, ['ls-files', '--', ...patterns]) : '';
  if (files === undefined) return;
  return { ...withoutFiltered(lines, files.split('\n').filter(Boolean)), submodules };
}

/** The second letter is about the file on disk, the first about what is staged. */
const isChangedOnDisk = (line: string): boolean => line[1] === 'M';

/** These lines of `git status --short` without what they say of the files on disk that `git ls-files` gave as `files`. */
function withoutFiltered(lines: string[], files: string[]): Omit<Seen, 'submodules'> {
  // The status also puts a name with a space in quotes.
  const named = new Set(files.map((name) => (name.includes(' ') && !name.startsWith('"') ? `"${name}"` : name)));
  const filtered: string[] = [];
  const certain = lines.flatMap((line) => {
    // Of `old -> new` the last: only a name in quotes has a space.
    const name = line.slice(line.lastIndexOf(line.endsWith('"') ? ' "' : ' ') + 1);
    if (!isChangedOnDisk(line) || !named.has(name)) return [line];
    filtered.push(name);
    return line[0] === ' ' ? [] : [`${line[0]} ${line.slice(2)}`];
  });
  return { lines: certain, filtered };
}

/** How many changes the model is told by name. */
const MAX_SHOWN = 20;

/** What the model is told of the changes. */
function changesText(seen: Seen | undefined): string {
  if (!seen) return 'uncommitted changes: unknown (git status failed or took too long)';
  const { lines } = seen;
  const unseen = unseenClauses(seen);
  if (!lines.length)
    return [unseen.length ? 'no uncommitted changes seen' : 'working tree clean', ...unseen].join('\n');
  const more = lines.length > MAX_SHOWN ? [`… ${lines.length - MAX_SHOWN} more`] : [];
  return ['uncommitted changes:', ...lines.slice(0, MAX_SHOWN), ...more, ...unseen].join('\n');
}
