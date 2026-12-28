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

/** How a command is started that has a store of its own for git-lfs. */
interface LfsStart {
  env: Record<string, string>;
  /** What goes before the command's own words. */
  words: string[];
}

/**
 * What has git-lfs write in the folder `store`, for a command whose git runs in `folder` and that gets `env`. What the
 * repository's own store holds is still found: a diff with `textconv` or an external program asks for the content of
 * committed files, and git-lfs would fetch it again. It looks there because git names that repository as one more to
 * take objects from, which changes nothing for git itself.
 *
 * git doesn't hand that name on to the git that it starts in a submodule. So `git diff --submodule=diff` still ends
 * where it needs the content of such a file in one.
 */
export function lfsStart(store: string, folder: string, env: NodeJS.ProcessEnv): LfsStart {
  // The owner may have settings in the environment already: this is one more.
  const count = /^\d+$/.test(env.GIT_CONFIG_COUNT ?? '') ? Number(env.GIT_CONFIG_COUNT) : 0;
  const settings = {
    GIT_CONFIG_COUNT: String(count + 1),
    [`GIT_CONFIG_KEY_${count}`]: 'lfs.storage',
    [`GIT_CONFIG_VALUE_${count}`]: store,
  };
  const at = realRoot(folder);
  const common = commonDir(at);
  if (!common) return { env: settings, words: [] };
  const other = join(store, 'own');
  const words = [
    '/bin/sh',
    '-c',
    WITH_OWN_STORE,
    'sh',
    at,
    common,
    String(count),
    other,
    inList(join(other, 'objects')),
  ];
  if (!existsSync(join(common, 'lfs', 'objects'))) return { env: settings, words };
  const others = [env.GIT_ALTERNATE_OBJECT_DIRECTORIES, inList(join(common, 'objects'))].filter(Boolean);
  return { env: { ...settings, GIT_ALTERNATE_OBJECT_DIRECTORIES: others.join(delimiter) }, words };
}

/** A path for a list with colons between its paths. git and git-lfs both read one in quotes, with a colon as a number. */
const inList = (path: string) => JSON.stringify(path).replaceAll(':', '\\072');

/**
 * The shell code that starts a command (all words after the fifth) so that git-lfs also finds what is in the store that
 * the owner has set for it, `lfs.storage`. In another repository git-lfs looks into the `lfs` folder only, so there is an
 * empty one in the temp folder then, whose `lfs` is a link to that store.
 *
 * It runs in the sandbox of the command: git goes by the project's config to answer, and a folder that quail itself
 * makes in a temp folder could be exchanged for a link before it puts something in there.
 *
 * `$1` is the folder that git runs in, `$2` the repository's own one, which a relative store is in, `$3` how many
 * settings the environment had before quail's, `$4` the empty repository and `$5` its objects, for a list (inList).
 */
const WITH_OWN_STORE = [
  'quail_own=$(GIT_CONFIG_COUNT=$3 git -C "$1" config --get lfs.storage 2>/dev/null)',
  'if [ "$quail_own" ]; then',
  '  case $quail_own in /*) ;; *) quail_own=$2/$quail_own ;; esac',
  '  /bin/mkdir -p "$4/objects" && /bin/ln -s "$quail_own" "$4/lfs" &&',
  '    export GIT_ALTERNATE_OBJECT_DIRECTORIES="${GIT_ALTERNATE_OBJECT_DIRECTORIES:+$GIT_ALTERNATE_OBJECT_DIRECTORIES:}$5"',
  'fi',
  'shift 5',
  'exec "$@"',
].join('\n');
