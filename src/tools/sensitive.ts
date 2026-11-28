import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { credentialsPath } from '../credentials';

/**
 * The one list of paths that need a human however they are reached, shared by the file tools (fs.ts, edit.ts) and
 * run_command (shell.ts): secret locations, whose reads ask in every mode, and files that run later outside the
 * sandbox, whose writes ask even in auto mode. Paths are compared by real path and ignoring case, because macOS disks
 * usually ignore it. `SENSITIVE_MARKERS` is the same list as plain text, for the backstop that asks about any shell
 * line naming one, however the name was built.
 */

/** `abs` with the home folder shown as ~. */
export const tildePath = (abs: string) => {
  const home = homedir();
  return abs === home || abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs;
};

export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  if (!rel) return '.';
  if (!rel.startsWith('..')) return rel;
  return tildePath(abs);
}

/** True when `p` is `root` or below it, by name only. */
export const within = (root: string, p: string) => {
  const r = relative(root, p);
  return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

/**
 * Where `abs` really is once symlinks are followed: the realpath of its deepest existing ancestor plus the part that
 * doesn't exist yet. A dangling symlink is followed to the file a write would create. Undefined when that can't be
 * worked out (a symlink loop, a folder quail can't read), which callers treat as unsafe. The native realpath also
 * gives the on-disk case on macOS, so `.GIT/hooks` comes back as `.git/hooks` when that folder exists.
 */
export function realTarget(abs: string, hops = 0): string | undefined {
  if (hops > 40) return; // the kernel's own symlink limit is about this
  const rest: string[] = [];
  let p = abs;
  for (;;) {
    try {
      return join(realpathSync.native(p), ...rest);
    } catch {}
    let info: ReturnType<typeof lstatSync> | undefined;
    try {
      info = lstatSync(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return;
    }
    if (info) {
      if (!info.isSymbolicLink()) return;
      try {
        const link = resolve(realpathSync.native(dirname(p)), readlinkSync(p));
        return realTarget(join(link, ...rest), hops + 1);
      } catch {
        return;
      }
    }
    const parent = dirname(p);
    if (parent === p) return;
    rest.unshift(basename(p));
    p = parent;
  }
}

/** The project root's real path (temp dirs on macOS are under /var, a symlink to /private/var). */
export const realRoot = (cwd: string) => realTarget(resolve(cwd)) ?? resolve(cwd);

/** Places in the home folder that hold credentials, and what they hold. */
const HOME_SECRETS: [path: string, holds: string][] = [
  ['.ssh', 'your SSH keys'],
  ['.aws', 'your AWS credentials'],
  ['.gnupg', 'your GPG keys'],
  ['.kube', 'your Kubernetes credentials'],
  ['.docker/config.json', 'your Docker registry logins'],
  ['.netrc', 'your saved logins for remote hosts'],
  ['.npmrc', 'your npm tokens'],
  ['.pypirc', 'your PyPI tokens'],
  ['.git-credentials', 'your saved git passwords'],
  ['.pgpass', 'your PostgreSQL passwords'],
  ['.config/gh', 'your GitHub CLI token'],
  ['.config/gcloud', 'your Google Cloud credentials'],
  ['.azure', 'your Azure credentials'],
  ['Library/Keychains', 'your macOS keychains'],
];

const ENV_FILE = /^\.env(\..+)?$/i;

/**
 * Text that marks a secret (or a file that runs later) in a shell line, compared ignoring case. The home locations
 * above, plus names that hold secrets wherever they are: credentials files, `/proc/…/environ`, shell histories.
 */
export const SECRET_MARKERS = [
  ...HOME_SECRETS.map(([path]) => path).filter((p) => p !== 'Library/Keychains'),
  ...['keychains', 'credentials', 'environ', 'gcloud', '_history'],
];

/**
 * Text that marks a file that runs later outside the sandbox (see runsLaterReason), lower case. `.git/` covers the
 * hooks folder; `hookspath` (git's `core.hooksPath`) and `--git-path` (which prints where a hook lives) cover the
 * ways to reach a hook without naming `.git/`. A bare `hooks` would catch every React `src/hooks/` folder.
 */
export const RUNS_LATER_MARKERS = ['.git/', 'hookspath', '--git-path', '.husky', '.quail', '.envrc'];

export interface SecretLocation {
  path: string;
  /** The real path, lower case. */
  real: string;
  /** As the user would write it (`~/.ssh`). */
  shown: string;
  holds: string;
}

/** The secret locations, worked out when called so they follow HOME and QUAIL_CONFIG_DIR as they are now. */
export function secretLocations(): SecretLocation[] {
  const home = homedir();
  const creds = credentialsPath();
  return [
    ...HOME_SECRETS.map(([p, holds]) => ({ path: join(home, p), shown: `~/${p}`, holds })),
    { path: creds, shown: tildePath(creds), holds: "quail's saved API keys" },
  ].map((l) => ({ ...l, real: (realTarget(l.path) ?? l.path).toLowerCase() }));
}

/**
 * Why reading `abs` needs a human in every mode, or undefined for an ordinary path: it is (or is inside) a well-known
 * secret location (~/.ssh, ~/.aws, quail's credentials.json, …), or a `.env` file outside the project. Compared by
 * real path and ignoring case, so a symlink or `~/.SSH` doesn't get around it. Reads HOME when called.
 */
export function secretPathReason(abs: string, cwd = process.cwd()): string | undefined {
  const shown = displayPath(cwd, abs);
  const real = realTarget(abs);
  if (real === undefined) return `quail can't tell where ${shown} leads (a symlink loop or a folder it can't read)`;
  const key = real.toLowerCase();
  for (const loc of secretLocations()) {
    if (!within(loc.real, key)) continue;
    return shown === loc.shown
      ? `${shown} holds ${loc.holds}`
      : `${shown} is in ${loc.shown}, which holds ${loc.holds}`;
  }
  if ((ENV_FILE.test(basename(real)) || ENV_FILE.test(basename(abs))) && !within(realRoot(cwd), real))
    return `${shown} is an environment file outside the project, and those usually hold secrets`;
}

/** Like secretPathReason, and also when a secret location is inside the folder being searched. */
export function searchSecretReason(root: string, cwd: string): string | undefined {
  const direct = secretPathReason(root, cwd);
  if (direct) return direct;
  const key = realTarget(root)?.toLowerCase();
  const found = key && secretLocations().find((l) => within(key, l.real) && existsSync(l.path));
  if (found) return `${displayPath(cwd, root)} contains ${found.shown}, which holds ${found.holds}`;
}

/**
 * Why a write to `rel` (relative to the project's real path) needs a human: the file runs later, outside the sandbox.
 * Matched at any depth, since a nested clone (`vendor/lib/.git/hooks`), a workspace package's `.husky/` or a
 * sub-folder's `.envrc` runs just the same as the root's.
 */
export function runsLaterReason(rel: string): string | undefined {
  const shown = rel.split(sep).join('/');
  // Lower case: on a case-insensitive disk (macOS) `.GIT/hooks` is `.git/hooks`.
  const parts = shown.toLowerCase().split('/');
  const git = parts.indexOf('.git');
  if (git >= 0) {
    const [second, third] = parts.slice(git + 1);
    if (second === 'hooks')
      return `writes a git hook (${shown}), a program git runs outside the sandbox on your next commit, merge or checkout`;
    if (second === 'config' && third === undefined)
      return `changes git's config (${shown}), which can make git run programs (hooksPath, aliases, filters)`;
    return `changes git's own files (${shown}), which can make git run programs or break the repository`;
  }
  if (parts.includes('.quail'))
    return `changes quail's project settings (${shown}); permissions, hooks, commands and agents there apply to later sessions`;
  if (parts.includes('.husky')) return `changes a husky hook (${shown}), a program that runs on your next commit`;
  if (parts.at(-1) === '.envrc') return `changes ${shown}, a shell script direnv runs when you enter that folder`;
}

/** The names runsLaterReason looks for inside a project, for matching a path that is only partly known (`.gi*`). */
export const RUNS_LATER_NAMES = ['.git', '.quail', '.husky', '.envrc'];

/**
 * Why a shell line needs a human because its text names a secret or a file that runs later, however the command is
 * built: the backstop for what the line reader can't follow (variables, `cd` then a relative path, generated names).
 */
export function sensitiveTextReason(text: string): string | undefined {
  const lower = text.toLowerCase();
  const secret = SECRET_MARKERS.find((m) => lower.includes(m.toLowerCase()));
  if (secret) return `the command mentions ${secret}, which can hold secrets`;
  const later = RUNS_LATER_MARKERS.find((m) => lower.includes(m));
  if (later) return `the command mentions ${later}, where files run later outside the sandbox`;
}
