import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { realRoot } from '../pathutil';
import { secretsIn } from '../tools/sensitive';
import { type Listing, listTree } from './tree';

/**
 * Room for git's output. execFileSync's default is 1 MiB: a repository whose file names pass that made the call throw,
 * the error was swallowed, and the file list fell back to a walk that ignores .gitignore (#299).
 */
const SH_MAX_BUFFER = 256 * 1024 * 1024;

export function sh(cwd: string, cmd: string, args: string[], trim = true): string {
  return run(cwd, cmd, args, trim) ?? '';
}

/** A command's output, or undefined when it failed, timed out (3 s) or could not start. */
function run(cwd: string, cmd: string, args: string[], trim: boolean): string | undefined {
  try {
    const out = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
      maxBuffer: SH_MAX_BUFFER,
    });
    return trim ? out.trim() : out;
  } catch {
    return undefined;
  }
}

/** Whether `cwd` is inside a git work tree (false when git is missing or the folder isn't a repo). */
export function insideGitWorkTree(cwd: string): boolean {
  return sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']) === 'true';
}

/**
 * The files of the project, named as they are on disk. `-z` ends each name with a NUL and stops git quoting: without it
 * git prints "lib/caf\303\251.ts" (octal escapes in quotes) for any name with a non-ASCII character, a quote or a tab,
 * which is no file at all (#252).
 */
export function projectFiles(cwd: string): string[] {
  return listProjectFiles(cwd)?.paths ?? [];
}

/**
 * Whether nothing is at `path` any more, also when a file took the place of a folder on the way to it (ENOTDIR). A
 * path quail may not look at counts as still there.
 */
export function isGone(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOTDIR';
  }
}

/** The most files and folders listed in a folder outside a repository; the walk stops there. */
const MAX_WALKED_PATHS = 2000;

/** What the walk of a folder outside a repository leaves out, as a repository's .gitignore would. */
const NOT_PROJECT_FILES = new Set(['node_modules', '.git', 'dist', 'build', '.venv', '__pycache__']);

/**
 * Whether `cwd` is below the top of a repository that ignores what it holds: a `.gitignore` further up names the
 * folder, or everything (a home folder kept in git often does). A repository's own top folder is never taken for one:
 * what is ignored there is the project's own choice.
 */
function ignoredFromAbove(cwd: string): boolean {
  if (!sh(cwd, 'git', ['rev-parse', '--show-prefix'])) return false;
  // Asked first: below a folder that is ignored by name, `ls-files --directory` ends with an internal error (git 2.56).
  if (sh(cwd, 'git', ['check-ignore', '.'])) return true;
  return sh(cwd, 'git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory']) !== '';
}

/**
 * The files of the project as projectFiles names them, or undefined when they could not be listed: `git ls-files`
 * failed or timed out inside a repository, or a folder outside one could not be read. A caller comparing two lists
 * (code mode's "Files changed this session") must not read a failed listing as every file deleted, nor a path only one
 * of them has as created or deleted (see filesChanged). A project that a parent folder's .gitignore hides is walked
 * like a folder outside a repository: git gives an empty list for it, and the model took the folder for empty (#517).
 *
 * The model is shown this list, and code_nav reads what is on it, without a question. So when the project is the home
 * folder, or links to it, what is in ~/.ssh and the other secret folders is left out, as list_dir does.
 */
export function listProjectFiles(cwd: string): Listing | undefined {
  const isSecret = secretsIn(cwd, cwd);
  const listed = run(cwd, 'git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], false);
  if (listed !== undefined) {
    const paths = listed.split('\0').filter(Boolean);
    if (paths.length || !ignoredFromAbove(cwd))
      return { paths: withoutSecrets(cwd, paths, isSecret), covers: () => true };
    const walked = walkProject(cwd, isSecret);
    return walked && { ...walked, ignored: true };
  }
  // Inside a repository a failed listing stays failed: the walk below can't tell ignored files from the rest.
  return insideGitWorkTree(cwd) ? undefined : walkProject(cwd, isSecret);
}

/** `paths` of the project without those in a folder that `isSecret` names by its real path. */
function withoutSecrets(cwd: string, paths: string[], isSecret: (real: string) => boolean): string[] {
  const root = realRoot(cwd);
  const known = new Map<string, boolean>(); // each folder is checked once: a repository can have 30,000 files
  return paths.filter((path) => {
    const folder = dirname(path);
    if (!known.has(folder)) known.set(folder, isSecret(join(root, folder)));
    return !known.get(folder);
  });
}

/** The files and folders on the disk, for a folder git can't list; undefined when it can't be read. */
function walkProject(cwd: string, isSecret: (real: string) => boolean): Listing | undefined {
  try {
    return listTree(cwd, MAX_WALKED_PATHS, NOT_PROJECT_FILES, isSecret);
  } catch {
    return undefined;
  }
}
