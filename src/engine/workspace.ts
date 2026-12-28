import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { gitGlances } from '../git/glance';
import { gitProgram } from '../git/program';
import { projectsDir } from '../paths';
import { realTarget } from '../pathutil';

const run = promisify(execFile);

/** A project folder name: lowercase letters, digits, dot, dash and underscore, at most 64, never starting with a dot. */
const NAME = /^[a-z0-9_-][a-z0-9._-]{0,63}$/;

/** A clone of a big repository over a slow link still finishes; a hung one doesn't hold the server forever. */
const CLONE_TIMEOUT_MS = 10 * 60_000;

/**
 * The folder name for a clone: `wanted` when it is a valid name, else one made from the URL's last path segment
 * (lowercased, `.git` dropped, other characters turned into dashes). Undefined means refuse: a name that could climb
 * out of the projects folder or hide in it never reaches the filesystem.
 */
export function projectName(url: string, wanted?: string): string | undefined {
  if (wanted !== undefined) return NAME.test(wanted) ? wanted : undefined;
  const last = url.replace(/\/+$/, '').split('/').pop() ?? '';
  const derived = decodeURIComponentSafe(last)
    .replace(/\.git$/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^[-.]+|-+$/g, '');
  return NAME.test(derived) ? derived : undefined;
}

/**
 * Clones a repository into the projects folder so a code-mode conversation can work in it. Only https URLs are
 * cloned, without credentials in them: git gets a token from the credential helper the server image configures, so
 * the token never sits in a URL, a remote or the model's context. The URL goes to git as an argument after `--`,
 * never through a shell, and git may use no other transport even if the server redirects. `allowFileUrls` is for the
 * tests, which clone a local bare repository.
 */
export async function cloneProject(
  url: string,
  name?: string,
  signal?: AbortSignal,
  o: { allowFileUrls?: boolean } = {},
): Promise<{ name: string; path: string }> {
  const refusal = urlRefusal(url, o.allowFileUrls === true);
  if (refusal) throw new Error(refusal);
  const folder = projectName(url, name);
  if (!folder) throw new Error('Choose a project name of letters, digits, dots, dashes or underscores.');
  const root = projectsDir();
  const path = join(root, folder);
  if (exists(path)) throw new Error(`A project called ${folder} already exists. Remove it or choose another name.`);
  mkdirSync(root, { recursive: true });
  const allowed = o.allowFileUrls ? ['-c', 'protocol.file.allow=always'] : [];
  try {
    await run(
      gitProgram(root),
      [
        '-c',
        'protocol.allow=never',
        '-c',
        'protocol.https.allow=always',
        ...allowed,
        'clone',
        '--quiet',
        '--',
        url,
        path,
      ],
      { signal, timeout: CLONE_TIMEOUT_MS, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } },
    );
  } catch (e) {
    throw new Error(cloneFailure(e, url));
  }
  return { name: folder, path };
}

/**
 * Makes git's output safe to show: credentials, query strings and fragments are removed from every URL in it, and
 * absolute paths (the server's folders) shrink to their last name. The credentials end at the LAST `@` before the
 * first `/` after the scheme, because a password may itself hold an `@` (not a `/`, which would end the authority).
 */
export function stripUrlCredentials(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^\s/]*@)?([^\s'"<>]*)/gi, (_all, scheme: string, _creds, rest: string) => {
      const noQuery = rest.replace(/[?#].*$/, '');
      return `${scheme}${noQuery}`;
    })
    .replace(
      /(^|[\s'"(])(\/(?:[\w.@+-]+\/)+)([\w.@+-]+)/g,
      (_all, lead: string, _dir, name: string) => `${lead}${name}`,
    );
}

/**
 * The sentence for a failed clone: git's own `fatal:` or `error:` line, without credentials, and what to check.
 * `execFile` puts the whole command line in the error's message and git's reason in its stderr, so the message alone
 * says nothing about why. Always one line, because the page shows only that.
 */
export function cloneFailure(e: unknown, url: string): string {
  const err = e as { stderr?: unknown; killed?: boolean; signal?: unknown; code?: unknown };
  if (err?.killed || err?.signal === 'SIGTERM') {
    return 'The clone took too long or was stopped. Check the repository address and the network, then try again.';
  }
  const stderr = typeof err?.stderr === 'string' ? stripUrlCredentials(err.stderr) : '';
  const lines = stderr
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const reason = lines.find((l) => /^(fatal|error):/i.test(l)) ?? lines.at(-1);
  if (err?.code === 'ENOENT') return 'Cloning needs git, and quail could not run it. Install git on this machine.';
  if (!reason) return `git could not clone ${stripUrlCredentials(url)}. Check the address and try again.`;
  if (/authentication failed|could not read (username|password)|terminal prompts disabled|\b40[13]\b/i.test(reason)) {
    return `${reason}. Check that GITHUB_TOKEN is set and may read this repository.`;
  }
  if (/not found|does not exist|\b404\b/i.test(reason)) {
    return `${reason}. Check the repository address, and that GITHUB_TOKEN may see it if it is private.`;
  }
  return `${reason}. Check the repository address and that this server can reach it.`;
}

/** The names of the cloned projects, in order. A symlink in the projects folder is none, wherever it leads. */
function projectNames(): string[] {
  try {
    return readdirSync(projectsDir(), { withFileTypes: true })
      .filter((e) => e.isDirectory() && NAME.test(e.name))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/** Whether there is a cloned project called `name`, exactly as projects are listed. */
export const hasProject = (name: string): boolean => projectNames().includes(name);

/** A cloned project as listProjects gives it. */
export type Project = { name: string; path: string; branch: string; dirty: boolean; updated: number };

/**
 * The cloned projects, by name, with their branch, whether they have uncommitted changes, and when they changed. A clone
 * is someone else's repository, so git runs nothing that it names (gitGlance). The branch is `HEAD` when the head is
 * detached, and `?` when git could not say.
 */
export async function listProjects(): Promise<Project[]> {
  const paths = projectNames().map((name) => join(projectsDir(), name));
  // By their real paths, so that a card asked for at the same time shares the look (projects.glance).
  const git = await gitGlances(paths.map((path) => realTarget(path) ?? path));
  return paths.flatMap((path, i) => {
    // One may have been removed while git looked.
    const updated = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (updated === undefined) return [];
    const { branch = 'HEAD', changed = 0 } = git[i] ?? { branch: '?' };
    return [{ name: basename(path), path, branch, dirty: changed > 0, updated }];
  });
}

/**
 * Deletes a cloned project. Refuses a name that isn't one, a folder that is a symlink or resolves anywhere but
 * directly inside the projects folder, and a project a conversation is using (`inUse`, from the hub, called with the
 * project's real path). False when there was no such project.
 */
export async function removeProject(
  name: string,
  inUse: (path: string) => boolean | Promise<boolean> = () => false,
): Promise<boolean> {
  if (!NAME.test(name)) throw new Error(`${name} is not a project name.`);
  mkdirSync(projectsDir(), { recursive: true });
  const root = realpathSync(projectsDir());
  const path = join(root, name);
  let link: boolean;
  try {
    link = lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
  if (link || dirname(realpathSync(path)) !== root) {
    throw new Error(`${name} points outside the projects folder, so quail won't delete it. Remove it by hand.`);
  }
  if (await inUse(path)) {
    throw new Error(
      `A conversation in ${name} is working or waiting for an answer. Stop it or answer it, then remove the project.`,
    );
  }
  rmSync(path, { recursive: true, force: true });
  return true;
}

/** The name of the project `folder` was in when that project is there no longer; undefined for any other folder. */
export function removedProject(folder: string): string | undefined {
  // A conversation keeps its folder's real path, which the projects folder's own may differ from (/var on a Mac).
  const root = realTarget(projectsDir());
  if (root === undefined) return undefined;
  const [name] = relative(root, realTarget(folder) ?? folder).split(sep);
  return NAME.test(name) && !exists(join(root, name)) ? name : undefined;
}

/** Why a URL can't be cloned, or undefined when it can. Anything that doesn't parse as a URL is refused. */
function urlRefusal(url: string, allowFile: boolean): string | undefined {
  const refuse = 'Only https:// repository URLs can be cloned, without a name or token in them.';
  if (url.startsWith('-')) return refuse;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return refuse;
  }
  if (parsed.username || parsed.password) return refuse;
  if (parsed.protocol === 'https:' && parsed.hostname) return undefined;
  if (allowFile && parsed.protocol === 'file:') return undefined;
  return refuse;
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
