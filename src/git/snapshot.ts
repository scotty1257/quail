import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { gitSays } from '../repo/project';
import { isInAnotherSandbox } from '../sandbox';
import { gitlinkPaths, nameList } from './checkpoints';
import { comparisonFor } from './indexcopy';

/**
 * What git says of a project's changes, and what it can't say when quail asks (src/git/ask.ts), so that no one is told
 * that a file has changed, or a folder has not, when nobody looked:
 * - Filters are off, so a file that one of them rewrites (git-lfs, git-crypt) can't be compared with the committed one.
 *   git would have to when the file's time is not the one in the index, and when both were written in the same second:
 *   right after a clone or a switch of branches that may be every such file.
 * - For the files in a submodule git would start another git in there, which goes by the submodule's own config.
 */
export interface Unseen {
  /** The files that a filter rewrites and that may have changed (Comparison in src/git/indexcopy.ts). */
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

/** Why there is no answer to a question for which git has to look into files (`command`). */
export const whyUnknown = (command: string): string =>
  isInAnotherSandbox()
    ? "quail runs in another program's sandbox, where it can't have git look at files"
    : `${command} failed or took too long`;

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
  const seen = changesIn(cwd, gitDir);
  return { branch, changes: seen?.lines.length ?? 0, text: `branch: ${branch}\n${changesText(seen)}` };
}

/** The lines of `git status --short` that are certain, and the rest. */
interface Seen extends Unseen {
  lines: string[];
}

/** `git status` in the form that is counted and shown here, whatever the owner has set for their own eyes. */
const STATUS = [
  ...['-c', 'color.status=false', '-c', 'status.relativePaths=true'],
  ...['status', '--short', '--no-branch', '--ignore-submodules=dirty'],
];

/** Undefined when one of the questions failed or took too long. */
function changesIn(cwd: string, gitDir: string): Seen | undefined {
  const by = comparisonFor(cwd, gitDir);
  if (!by) return;
  const status = gitSays(cwd, [...STATUS, ...by.paths], { index: by.index });
  const held = gitSays(cwd, LIST_INDEX);
  if (status === undefined || held === undefined) return;
  return { lines: status.split('\n').filter(Boolean), filtered: by.filtered, submodules: submodulesIn(cwd, held) };
}

/** How many changes the model is told by name. */
const MAX_SHOWN = 20;

/** What the model is told of the changes. */
function changesText(seen: Seen | undefined): string {
  if (!seen) return `uncommitted changes: unknown (${whyUnknown('git status')})`;
  const { lines } = seen;
  const unseen = unseenClauses(seen);
  if (!lines.length)
    return [unseen.length ? 'no uncommitted changes seen' : 'working tree clean', ...unseen].join('\n');
  const more = lines.length > MAX_SHOWN ? [`… ${lines.length - MAX_SHOWN} more`] : [];
  return ['uncommitted changes:', ...lines.slice(0, MAX_SHOWN), ...more, ...unseen].join('\n');
}
