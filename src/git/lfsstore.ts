import { existsSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { realRoot } from '../pathutil';
import { smallFileText } from '../util/smallfile';

/**
 * A store of its own for git-lfs, for a command that has the project closed to it (readingProfile in src/sandbox.ts).
 *
 * git-lfs writes a copy of every file that git compares into its store, which is in .git. So it does for a `git status`,
 * and when it can't, git ends without an answer at all, as git-lfs's filter is a `required` one. No file has to be
 * changed for that: git compares each one whose time is not older than its index, as after a clone.
 */

/** More than the path in a `.git` file or a `commondir` can have. */
const MAX_PATH_FILE = 8192;

/**
 * The repository's own folder for a command in `folder`, which its worktrees share, or undefined outside of one. It is
 * read from the files, which a command can have written: use it only for what another command may know and do.
 */
function commonDir(folder: string): string | undefined {
  const at = join(folder, '.git');
  if (!existsSync(at)) return folder === dirname(folder) ? undefined : commonDir(dirname(folder));
  // A linked worktree and a submodule have a file there: `gitdir: ` and a path.
  const link = smallFileText(at, MAX_PATH_FILE);
  if (link === undefined) return at;
  const gitDir = resolve(folder, link.trimEnd().replace(/^gitdir: /, ''));
  return resolve(gitDir, smallFileText(join(gitDir, 'commondir'), MAX_PATH_FILE)?.trimEnd() ?? '');
}

/**
 * The variables that have git-lfs write in the folder `store` for a command in `cwd` that gets `env`. What the
 * repository's own store holds is still found: a diff with `textconv` or an external program asks for the content of
 * committed files, and git-lfs would fetch it again. It looks there because git names that repository as one more to
 * take objects from, which changes nothing for git itself.
 */
export function lfsStoreEnv(store: string, cwd: string, env: NodeJS.ProcessEnv): Record<string, string> {
  // The owner may have settings in the environment already: this is one more.
  const count = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? '') ? Number(env.GIT_CONFIG_COUNT) : 0;
  const settings = {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'lfs.storage',
    [`GIT_CONFIG_VALUE_${count}`]: store,
  };
  const common = commonDir(realRoot(cwd));
  // A list with colons between its paths can't name one that has a colon.
  if (!common || common.includes(delimiter) || !existsSync(join(common, 'lfs', 'objects'))) return settings;
  const others = [env.GIT_ALTERNATE_OBJECT_DIRECTORIES, join(common, 'objects')].filter(Boolean);
  return { ...settings, GIT_ALTERNATE_OBJECT_DIRECTORIES: others.join(delimiter) };
}
