import { execFile } from 'node:child_process';
import { accessSync, chmodSync, constants, renameSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { writePrivateFile } from '../privatefs';
import { gitEnv, gitProgram } from './program';

const run = promisify(execFile);

/**
 * The one way quail starts git on the checkpoint store, the "shadow" repository that has the project as its work tree
 * (see Checkpoints). The store's own config names no program, and no command in the sandbox can write it, also when the
 * project is a folder that holds the store (guardedAreas in src/sandbox.ts). But a repository nested in the project is
 * an entry in the store's index, and to compare one with the disk git starts another git in the nested repository (`git
 * status`). That one goes by the config there, which a command in the sandbox can write, and would start the filters,
 * the fsmonitor and the hooks it names with all that the owner may do. `git add -A` asks every such entry, and has no
 * option against it (measured with git 2.56.1).
 *
 * So the git that git would start is a stand-in here. git looks for its own programs in GIT_EXEC_PATH first, and there
 * is a script in the store that says of any repository that it has no changes. The entry is one commit id, which git
 * reads by itself: that a nested repository has changes makes no difference to a checkpoint. So it doesn't matter what
 * is on the disk, or when: a look for repositories before each command would miss one that comes right after it.
 */

/** Where the stand-in is in the store. git takes its folder for the one with its own programs. */
const STAND_IN = 'stand-in/git';

/** Any other question fails, so that a command which needs a git of its own is noticed. No PATH is needed for it. */
const NO_CHANGES = `#!/bin/sh
# The git that git starts on quail's checkpoints (src/git/store.ts).
[ "$1" = status ] && exit 0
echo "quail lets git start no git $1 on its checkpoints" >&2
exit 1
`;

/** Puts the stand-in in the store, which may not be there yet. Every session does, before it starts git there. */
export function prepareStore(gitDir: string): void {
  const file = join(gitDir, STAND_IN);
  // Another session may be about to start git, which must not find one that can't be run yet.
  const made = `${file}.${process.pid}`;
  writePrivateFile(made, NO_CHANGES);
  chmodSync(made, 0o700);
  renameSync(made, file);
}

/**
 * Options for every command on the store. Signing is off: it would make every snapshot commit fail when the key is
 * locked or missing (--no-verify skips hooks, not signing), and a snapshot needs no signature. Attributes come from
 * git's well-known empty tree rather than the project's .gitattributes, so a project can't route its files through a
 * filter, diff or merge driver: they are stored and restored byte for byte.
 */
const OPTIONS = [
  ...['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false'],
  '--attr-source=4b825dc642cb6eb9a060e54bf8d69288fbee4904',
];

/** A store, and the folder it has the checkpoints of. */
export interface Store {
  gitDir: string;
  project: string;
}

/**
 * How git is started on the store with `args`, and `variables` for this one command. Throws when git would not find the
 * stand-in: it goes on along PATH then, and finds itself.
 */
export function storeCommand({ gitDir, project }: Store, args: string[], variables: NodeJS.ProcessEnv = {}) {
  const standIn = join(gitDir, STAND_IN);
  accessSync(standIn, constants.X_OK);
  // git puts the folder in front of PATH as it is.
  if (gitDir.includes(delimiter))
    throw new Error(`quail can't keep checkpoints in ${gitDir}, as there is a “${delimiter}” in the path`);
  const rest = [...OPTIONS, `--git-dir=${gitDir}`, ...args];
  const env = { ...storeEnv(), ...variables, GIT_EXEC_PATH: dirname(standIn) };
  return { program: gitProgram(project), rest, env };
}

/**
 * Packs the loose objects of a store. `gc` is a row of git's own programs, so here they are the real ones. They look at
 * the store alone and ask no nested repository.
 */
export async function packStore(gitDir: string): Promise<void> {
  // In the store: quail's own folder is the project, where a command in the sandbox can write what a path leads to.
  const o = { cwd: gitDir, env: storeEnv(), timeout: 120_000 };
  await run(gitProgram(gitDir), [`--git-dir=${gitDir}`, 'gc', '--quiet', '--prune=now'], o);
}

/**
 * The environment for the store's git: gitEnv, without the user's system and global git config. Those can define
 * filters (git-lfs's clean and smudge), hooks (core.hooksPath, which may be a path in the project), fsmonitor and
 * line-ending rewrites, which would run programs on every snapshot and change what a rewind writes back.
 *
 * The locale is C: quail reads git's messages (which files an add skipped, whether it died), and a git with
 * translations answers in the owner's language otherwise. File names are bytes to git and are not affected.
 */
const storeEnv = (): NodeJS.ProcessEnv => ({
  ...gitEnv(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  LC_ALL: 'C',
});
