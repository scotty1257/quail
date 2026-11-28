import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { credentialsPath } from '../credentials';

/**
 * Paths that need a human however they are reached: secret locations (reading them asks in every mode) and files
 * that run later outside the sandbox (writing them asks, even in auto mode). The command checks in shell.ts use
 * these; they work on names and the real path of the part that exists, and compare ignoring case, because macOS
 * disks usually do.
 */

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
];

const ENV_FILE = /^\.env(\..+)?$/i;

export interface SecretLocation {
  /** Absolute, lower case. */
  path: string;
  /** As the user would write it (`~/.ssh`). */
  shown: string;
  holds: string;
}

const tildePath = (abs: string) => {
  const home = homedir();
  return abs === home || abs.startsWith(home + sep) ? `~${abs.slice(home.length)}` : abs;
};

/** The secret locations, worked out when called so they follow HOME and QUAIL_CONFIG_DIR as they are now. */
export function secretLocations(): SecretLocation[] {
  const home = homedir();
  const creds = credentialsPath();
  const named = [
    ...HOME_SECRETS.map(([p, holds]) => ({ path: join(home, p), shown: `~/${p}`, holds })),
    { path: creds, shown: tildePath(creds), holds: "quail's saved API keys" },
  ];
  // Both the name and the real path: a home folder reached through a symlink still counts.
  return named.flatMap((l) => [...new Set([l.path, realPath(l.path)])].map((p) => ({ ...l, path: p.toLowerCase() })));
}

/** True when `p` is `root` or below it, by name only. */
export const within = (root: string, p: string) => {
  const r = relative(root, p);
  return r !== '..' && !r.startsWith(`..${sep}`) && !isAbsolute(r);
};

/**
 * `abs` with the symlinks in its existing part followed, so a committed link like `docs -> ~/.ssh` is seen for what
 * it is. A path that can't be resolved comes back as it was; callers check both forms.
 */
export function realPath(abs: string): string {
  const rest: string[] = [];
  let p = abs;
  for (let i = 0; i < 256; i++) {
    try {
      return join(realpathSync.native(p), ...rest);
    } catch {}
    const parent = dirname(p);
    if (parent === p) break;
    rest.unshift(basename(p));
    p = parent;
  }
  return abs;
}

/** Why reading (or writing) `abs` touches secrets: it is in a secret location, or is a `.env` file outside `cwd`. */
export function secretPathReason(abs: string, cwd: string): string | undefined {
  for (const form of new Set([abs, realPath(abs)])) {
    const key = form.toLowerCase();
    const found = secretLocations().find((l) => within(l.path, key));
    if (found) return `reads ${found.shown}, which holds ${found.holds}`;
    const inProject = [resolve(cwd), realPath(resolve(cwd))].some((root) => within(root.toLowerCase(), key));
    if (ENV_FILE.test(basename(form)) && !inProject)
      return `reads ${tildePath(form)}, an environment file outside the project, and those usually hold secrets`;
  }
}

/** Why searching the folder `abs` recursively would read secrets: a secret location is inside it. */
export function containsSecretReason(abs: string): string | undefined {
  for (const form of new Set([abs, realPath(abs)])) {
    const found = secretLocations().find((l) => within(form.toLowerCase(), l.path));
    if (found) return `searches ${tildePath(form)}, which contains ${found.shown} (${found.holds})`;
  }
}

/**
 * Why writing `abs` needs a human even in auto mode: the file runs later, outside the sandbox. Git's own files
 * (hooks and config especially) anywhere, and in the project `.quail/` (permissions, hooks and commands for later
 * sessions), `.husky/` and `.envrc` (direnv runs any `.envrc` above the folder you enter, so that one counts anywhere).
 */
export function runsLaterReason(abs: string, cwd: string): string | undefined {
  for (const form of new Set([abs, realPath(abs)])) {
    const parts = form.toLowerCase().split(sep);
    const git = parts.indexOf('.git');
    if (git >= 0) {
      if (parts[git + 1] === 'hooks')
        return `writes a git hook (${tildePath(form)}), a program git runs outside the sandbox on your next commit`;
      return `changes git's own files (${tildePath(form)}), which can make git run programs`;
    }
    if (parts.at(-1) === '.envrc') return `changes ${tildePath(form)}, a shell script direnv runs when you enter it`;
    for (const root of new Set([resolve(cwd), realPath(resolve(cwd))])) {
      if (!within(root.toLowerCase(), form.toLowerCase())) continue;
      const first = relative(root.toLowerCase(), form.toLowerCase()).split(sep)[0];
      if (first === '.quail')
        return `changes quail's project settings (${relative(root, form)}), which apply to later sessions`;
      if (first === '.husky') return `changes a husky hook (${relative(root, form)}), which runs on your next commit`;
    }
  }
}

/** Where `runsLaterReason` looks inside a project, for matching a path that is only partly known (`.gi*`). */
export const runsLaterNames = ['.git', '.quail', '.husky', '.envrc'];
