import { type ChildProcessByStdio, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import type { Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { discoverPlugins } from './extensions/plugins';
import { readingStart } from './git/readingstart';
import {
  checkpointsDir,
  claudePluginsDir,
  commandsDir,
  configDir,
  configPath,
  dataDir,
  ownPrivatePaths,
  type PrivatePath,
  stateDir,
} from './paths';
import { inOneLook, linkProblem, oncePerLook, onTheWay, placeOf, realTarget, within } from './pathutil';
import { PRIVATE_LIBRARY } from './privatepaths';
import { childEnv } from './util/childenv';
import { mayRun, startProblem } from './util/program';

/**
 * The macOS sandbox that auto mode runs shell commands in (and every mode those that only read, see readingProfile),
 * and the one way quail spawns a shell command: run_command, background jobs, hooks and checks all go through
 * spawnSandboxed, so they share the process-group stop and the Seatbelt profile. Programs of quail's own that could
 * start one that a command planted get the same sandbox (confinement). MCP servers share the stop alone (spawnGuarded)
 * and have a profile of their own (mcpProfile). It lives outside src/tools so settings.ts (hooks and checks) doesn't
 * depend on a tool.
 */

// ── the sandbox profile ─────────────────────────────────────────────────────

/** Where a path really is (see realTarget), or the path itself when that can't be worked out. */
const realish = (p: string) => realTarget(resolve(p)) ?? resolve(p);

/** Folders under home that sandboxed commands may write: package-manager caches and toolchain stores. */
const CACHE_DIRS = [
  ...['.npm', '.cache', '.pnpm-store', 'Library/Caches', 'Library/pnpm', '.bun', '.cargo/registry', '.cargo/git'],
  ...['go/pkg', '.gradle', '.m2', '.yarn', '.local/share/pnpm', '.local/share/uv', '.rustup', '.node-gyp', '.deno'],
  ...['.pyenv', '.config/yarn'],
];

/** Whether `p` is inside (or is) `root`, ignoring case as the macOS disk does. */
const inside = (root: string, p: string) => within(root.toLowerCase(), p.toLowerCase());

/**
 * The PATH folders a sandboxed command must not write, by real path: every absolute PATH entry inside an area the
 * sandbox lets it write, since a program planted there would later run outside the sandbox whenever its name is
 * typed. A missing entry counts too (the command could create it). The project's own package-manager folders
 * (`node_modules/.bin`, an activated `.venv/bin` or `venv/bin`) stay writable: installs fill them, and they only run in
 * that project, from code the model can already edit. Folders that outlive the project (`~/.bun/bin`) and a plain
 * `bin/` stay protected. Relative entries are
 * skipped: they name a different folder in every directory, so no rule can cover them.
 *
 * Without a `project` no such folder stays writable, for a command that installs nothing.
 */
/** Package-manager bin folders inside the project that installs must be able to write (see protectedPathDirs). */
const PROJECT_TOOL_BINS = /\/(?:node_modules\/\.bin|\.?venv\/bin)$/;

/** Whether a PATH folder, by its real path, holds the project's own tools. */
const isProjectTools = (project: string, dir: string) => inside(project, dir) && PROJECT_TOOL_BINS.test(dir);

/** The folders on PATH, as they are written there. */
const pathEntries = () => (process.env.PATH ?? '').split(':').filter((entry) => entry.startsWith('/'));

function protectedPathDirs(writable: string[], project: string | undefined): string[] {
  const dirs = new Set<string>();
  for (const dir of pathEntries().map(realish)) {
    if (!writable.some((area) => inside(area, dir))) continue;
    if (project && isProjectTools(project, dir)) continue;
    dirs.add(dir);
  }
  return [...dirs];
}

/**
 * The folders above each protected PATH folder that the sandbox lets a command write. They are denied as literals:
 * files can still be made inside them, but they can't be renamed or replaced, which would swap in a new PATH folder.
 */
function writableAncestors(dirs: string[], writable: string[]): string[] {
  const found = new Set<string>();
  for (const dir of dirs)
    for (let up = dirname(dir); ; up = dirname(up)) {
      if (writable.some((area) => inside(area, up))) found.add(up);
      if (up === dirname(up)) break;
    }
  return [...found];
}

/**
 * A sandbox with the network off, which the egress guard asks for once a conversation has read a secret. `note` is
 * what a command that fails in it is told (why, and how to let it out); `localPorts` are the ports of local services
 * quail knows forward data off the machine (the model server, a local provider, SearXNG, an HTTP MCP server).
 */
export interface Offline {
  note: string;
  localPorts: number[];
}

/**
 * The rules for a sandbox with the network off, which the egress guard asks for once a conversation has read a secret.
 * Checked with sandbox-exec on macOS 27. (Handing data to another app to send out is closed in every profile, online
 * too, by LAUNCH_RULES.)
 * - every outgoing connection is denied, unix sockets included: mDNSResponder answers DNS through one, and a DNS
 *   name can carry data out. curl, node's DNS lookups and a connection to 192.0.2.1 fail; node, python, tsc and
 *   vitest run as usual.
 * - localhost stays reachable (`withLocalhost`) for test suites' own servers, but only when no known local service
 *   listens there.
 *   Seatbelt can't deny one localhost port beside an allow of the rest: with `(remote ip "localhost:*")` anywhere in
 *   the profile, a rule for `localhost:11434` is ignored, whatever the order, and a profile that lists every other
 *   port fails to compile. So with a local model server (Ollama's default), localhost is denied as well. Other
 *   localhost services quail doesn't know of stay reachable when localhost is allowed.
 */
function offlineRules(withLocalhost: boolean): string {
  const localhost = withLocalhost ? '\n(allow network-outbound (remote ip "localhost:*"))' : '';
  return `
(deny network-outbound)${localhost}`;
}

/**
 * No command asks macOS to make ANOTHER app do its work: that app runs outside the sandbox, with the owner's full
 * rights. Denied in every profile (sandboxProfile, readingProfile, confinement), network on or off. Two routes:
 * - Launch Services: `/usr/bin/open` and the LSOpenURLs… APIs ask it to open a file, URL or app. The `lsopen`
 *   operation gates all of them, so denied, `open ./x.app`, `open index.html` and `open https://…` fail with LS error
 *   -54 and start nothing (measured, macOS 27). This denies the operation, not the launchservicesd mach-lookup: with
 *   the daemon unreachable `open` falls back to a local launch (error -13056) that starts the target suspended, outside
 *   the sandbox, where a later `kill -CONT` from the same command wakes it to run — so denying the mach-lookup is worse
 *   than useless. The daemon stays reachable and refuses the open itself.
 * - Apple Events: `osascript -e 'tell application "Foo" to …'` drives another app over one. `appleevent-send` denied,
 *   it fails with error -600.
 */
const LAUNCH_RULES = `
(deny lsopen)
(deny appleevent-send)`;

/**
 * A command changes nothing about what is mounted. All other rules go by paths, and a disk image that is put over a
 * folder makes another one of its path: of a PATH folder, or of the place where another project's repository says which
 * checkouts it has (src/git/checkout.ts). A filesystem reaches a folder four ways, and each is denied on its own.
 *
 * - A program that mounts by itself, or has one mounted on a folder it names, with the mount(2) syscall in its own
 *   process: file-mount. mount_nfs, mount_devfs, mount_apfs, mount_webdav, mount_ftp and the like end with "Operation
 *   not permitted" (macOS 27).
 * - diskarbitrationd, which mounts a disk in /Volumes or takes one away, where an image could stand for the owner's
 *   disk of that name: it is denied, so a command can't ask it. Without it `hdiutil attach` attaches nothing and says
 *   nothing of it, and `hdiutil create` and `diskutil` give another reason. So run_command asks before these
 *   (src/tools/classify.ts), and knows those reasons when a script gets them (src/tools/sandboxdenial.ts).
 * - An FSKit filesystem (msdos, exfat, …), whose mount(2) is made by fskitd, a separate entitled daemon, so file-mount
 *   on the command's own process doesn't reach it: a read-only `mount -F` of an attached device went over a closed
 *   folder under a profile with the first two rules alone. So the FSKit services are denied too, which refuses it
 *   ("Unable to invoke task"). The FSKit module for a URL (ftp) wouldn't load here even unsandboxed.
 * - storagekitd, a daemon as well, which mounts an attached disk on a folder for `diskutil mount`. Its second service
 *   has diskutil add a volume to an APFS disk, which it then mounts in /Volumes: with only the first one denied it still
 *   did. diskutil gives up without diskarbitrationd, and macOS refuses StorageKit to a program without Apple's
 *   entitlements, so today these two names only matter if one of those changes.
 *
 * A command can't attach a device of its own anyway (diskarbitrationd). automountd and MobileStorageMounter mount only
 * from root-owned maps or a connected device, out of a command's reach. Each rule still has to hold alone.
 */
const MOUNT_RULES = `
(deny file-mount file-unmount)
(deny mach-lookup
  (global-name "com.apple.DiskArbitration.diskarbitrationd")
  (global-name "com.apple.filesystems.fskitd")
  (global-name "com.apple.filesystems.fskitd.livefs")
  (global-name "com.apple.fskit.fskit_agent")
  (global-name "com.apple.fskit.fskit_helper")
  (global-name "com.apple.storagekitd")
  (global-name "com.apple.storagekitd.dm"))`;

/** What a rule of the profile is about. */
type Area = Pick<PrivatePath, 'path' | 'isStart'>;

/** The folders of PRIVATE_LIBRARY. */
const privateLibrary = (): Area[] => PRIVATE_LIBRARY.map(({ path }) => ({ path: join(homedir(), 'Library', path) }));

/**
 * The areas by real path, which is the one that macOS goes by. Without those that lead to a device: a history or
 * settings that are a link to /dev/null aren't there, and a rule for them would close /dev/null to every program.
 */
const reallyAt = (areas: Area[]): Area[] =>
  areas.map(({ path, isStart }) => ({ path: realish(path), isStart })).filter(({ path }) => !inside('/dev', path));

/**
 * What no command changes without a question: what is private, the settings that say what quail may do by itself, and
 * the stores of checkpoints. quail runs git on those outside the sandbox, by the config in them (src/git/store.ts).
 */
const guardedAreas = (): Area[] =>
  [...privateLibrary(), ...ownPrivatePaths(), { path: configPath() }, { path: checkpointsDir() }].map((area) => ({
    ...area,
    path: resolve(area.path),
  }));

/** Each of these areas where it is and, for a link, also where it leads. */
const closedToChanges = (areas: Area[]): Area[] =>
  areas.flatMap(({ path, isStart }) =>
    [...new Set([placeOf(path), realish(path)])].map((place) => ({ path: place, isStart })),
  );

/** What decides where these areas lead (onTheWay): a new link in the place of one would exchange an area for another. */
const waysTo = (areas: Area[]): string[] => [
  ...new Set(areas.flatMap(({ path }) => Object.values(onTheWay(path)).flat())),
];

/** Whether `p` is in an area, ignoring case as the macOS disk does. */
const isInArea = ({ path, isStart }: Area, p: string) =>
  isStart ? p.toLowerCase().startsWith(path.toLowerCase()) : inside(path, p);

/** Where a command in the sandbox may write, and what it may not change in there. */
interface WriteAreas {
  writable: string[];
  denied: Area[];
  /** The folders above that, and the links on the way: files can still be made in there, but none of them exchanged. */
  fixed: string[];
  /** The files of `also` in a place that is `denied`, as quail's own index copies are where the checkpoints lie. */
  reopened: string[];
  /**
   * The writable areas themselves, with the folders above them and the links on the way. All is allowed there but putting
   * a link in the place of one: the next sandbox goes by where they lead then, and would open the folder it leads to.
   * And the project's own `.git` where it has to stay (ownGit).
   */
  kept: string[];
}

/** The areas for the project at `cwd`, worked out once in a look: a log may name thousands of paths to compare. */
const writeAreas = (cwd: string): WriteAreas =>
  oncePerLook(`write areas ${cwd}`, () => inOneLook(() => findWriteAreas(cwd, { keepsProject: true })));

/** The folders that every command may write in, whatever its project: those for temp files and the caches. */
const sharedFolders = (): string[] => [
  ...[tmpdir(), '/private/tmp', '/private/var/folders'],
  ...CACHE_DIRS.map((d) => join(homedir(), d)),
];

/** The same by real path. */
const sharedAreas = (): string[] => sharedFolders().map(realish);

/** Whether every command in the sandbox may write at this real path, whatever its project. */
export const isOpenToAll = (path: string): boolean => sharedAreas().some((area) => inside(area, path));

/**
 * The `.git` of the project at the real path `project`, when a folder above has one too. Without its own the project
 * would be a part of that repository for git, and get the rules that the owner saved for it (src/git/checkout.ts).
 * Elsewhere a command may remove it, as it may everywhere one that wasn't there when it started (`git init`).
 */
function ownGit(project: string): string[] {
  const own = join(project, '.git');
  return mayBeThere(own) && hasGitAbove(project) ? [own] : [];
}

function hasGitAbove(folder: string): boolean {
  const up = dirname(folder);
  return up !== folder && (mayBeThere(join(up, '.git')) || hasGitAbove(up));
}

/** Whether there is anything at `path`, a link that leads nowhere too, or no telling: a command can close the project. */
function mayBeThere(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/**
 * What the profile lets a command write, and what it still denies in there: the PATH folders, what is private, quail's
 * settings or its checkpoints where the project is a folder that holds it (~/.local, ~/Library, a dotfiles folder that
 * config.toml leads to), the links on the way there, and the folders above all of these. A folder that could be renamed
 * would be readable under its new name (privateRules). `also` are folders to write in besides the project, by their
 * real paths.
 *
 * Without `keepsProject` the folder at `cwd` may be removed, as git does with a worktree. With `closesProject` nothing
 * in it is written, also where it lies in a temp folder or a cache.
 */
function findWriteAreas(
  cwd: string,
  { also = [], keepsProject, closesProject }: { also?: string[]; keepsProject: boolean; closesProject?: boolean },
): WriteAreas {
  const project = realish(cwd);
  const writable = [...(closesProject ? [] : [project]), ...also, ...sharedAreas()];
  const isWritable = (path: string) => writable.some((area) => inside(area, path));
  const guarded = guardedAreas();
  const areas = [...closedToChanges(guarded), ...(closesProject ? [{ path: project }] : [])];
  const closed = areas.filter(({ path }) => isWritable(path));
  const programs = protectedPathDirs(writable, closesProject ? undefined : project);
  const denied = [...programs.map((path) => ({ path })), ...closed];
  const ways = waysTo(guarded).filter(isWritable);
  const above = writableAncestors([...denied.map(({ path }) => path), ...ways], writable);
  const opened = [...(keepsProject ? [resolve(cwd)] : []), ...sharedFolders()];
  const places = [
    ...[...opened.map(realish), ...waysTo(opened.map((path) => ({ path }))).filter(isWritable)],
    ...(keepsProject ? ownGit(project) : []),
  ];
  const kept = [...new Set([...places, ...writableAncestors(places, writable)])];
  const reopened = also.filter((path) => denied.some((area) => isInArea(area, path)));
  return { writable, denied, fixed: [...new Set([...ways, ...above])], reopened, kept };
}

/** A path as the profile writes it. */
const quoted = (path: string) => JSON.stringify(path);

/** The filter for what is at a path: the folder or file, or every name that starts like it (PrivatePath.isStart). */
const filterFor = ({ path, isStart }: Area) => `(${isStart ? 'prefix' : 'subpath'} ${quoted(path)})`;

/**
 * What gives the content of a file. All of one that macOS stores compressed is in an attribute of it, which getxattr(2)
 * gives without opening the file.
 */
const CONTENT = 'file-read-data file-read-xattr';

/**
 * No search of the whole disk for files by their names (searchfs(2)), which finds those in a folder that can't be listed
 * too. It is closed whole, since macOS asks about the disk alone. `find` and Spotlight go other ways.
 */
const SEARCH_RULE = '\n(deny file-search)';

/**
 * The rules that close the owner's messages, mail and browsing, and quail's records, to a command. A command that
 * names one of them asks before it runs (src/tools/sensitive.ts); this is for the script that names none. Of quail's
 * own only the content is closed: the test guard (test/home-guard.ts) has to see their size and time. ~/.ssh and the
 * other secrets stay readable, since `git push` and package managers need them.
 */
function privateRules(): string {
  const [library, own] = [privateLibrary(), ownPrivatePaths()].map((areas) =>
    reallyAt(areas).map(filterFor).join('\n  '),
  );
  return `\n(deny file-read*\n  ${library})\n(deny ${CONTENT}\n  ${own})`;
}

/**
 * The same for a command that only reads: its words can name what is private in a way that quail doesn't see. It is
 * closed by content alone, since `ls -l ~/Library` fails when the size and time of a folder in there are closed too.
 */
function privateContentRule(): string {
  const areas = reallyAt([...privateLibrary(), ...ownPrivatePaths()]);
  return `\n(deny ${CONTENT}\n  ${areas.map(filterFor).join('\n  ')})`;
}

/**
 * The rule that no folder above what is private is copied whole. macOS asks about nothing in a folder that a program
 * clones (`clonefile`), so what is closed in there was open in the copy, under its new name. Only these folders are
 * closed to it: package managers clone those in their caches. A program that copies one of these file by file
 * (`cp -c`, copyfile(3), Foundation) gets all but what is private, as before. One that isn't there yet is named too:
 * quail may make it while the command runs. That none is moved or exchanged is up to the rules for writing.
 */
function wholeCopyRule(): string {
  const places = reallyAt([...privateLibrary(), ...ownPrivatePaths()]).map(({ path }) => path);
  const above = writableAncestors(places, ['/']).map((path) => `(literal ${quoted(path)})`);
  return `\n(deny file-clone\n  ${above.join('\n  ')})`;
}

/**
 * The profile for a command of the project at `cwd` that only reads and so runs without a question, in every mode. The
 * program behind its name may do more: git starts what the project's config names, and `python3` or `cat` can be a file
 * in the project's `.venv/bin`, which a command in the sandbox may write. So it can do no more than such a command: it
 * writes only in the temp folders and the caches, where npm and Apple's launchers keep files of their own, with the
 * same places closed in there, and the network is off when it is `offline`.
 *
 * The project is closed to it: nothing changes there in plan mode or before the owner was asked, and it also runs where
 * the project is the home folder or `/` (sandboxRootProblem). git does without the times it would note in its index, and
 * is started so that nothing else it would write there is missed (src/git/readingstart.ts).
 */
export function readingProfile(cwd: string, offline?: Pick<Offline, 'localPorts'>): string {
  return inOneLook(() => {
    const areas = findWriteAreas(cwd, { keepsProject: true, closesProject: true });
    return writingProfile(areas, networkRules(offline), privateContentRule());
  });
}

/** What the links right in a folder of quail's lead to: with dotfiles, config.toml itself is in another folder. */
function linkedFrom(folder: string): Area[] {
  try {
    const entries = readdirSync(folder, { withFileTypes: true });
    return entries.filter((entry) => entry.isSymbolicLink()).map(({ name }) => ({ path: join(folder, name) }));
  } catch {
    return []; // not there yet
  }
}

/**
 * What is closed to an MCP server: what is private, and quail's own folders whole, wherever the variables and links of
 * this Mac put them. The database holds what quail may do by itself, and the settings name programs that quail starts
 * outside any sandbox (hooks, the shell parts of commands, `sandbox = false` itself).
 */
const closedToServers = (): Area[] => [
  ...privateLibrary(),
  ...ownPrivatePaths(),
  ...[configDir(), dataDir(), stateDir()].map((path) => ({ path })),
  ...[configDir(), commandsDir(), dataDir()].flatMap(linkedFrom),
];

/** Whether a path is in what is closed to MCP servers, so that one which needs it can be told so. */
export const isClosedToServers = (path: string): boolean =>
  inOneLook(() => reallyAt(closedToServers()).some((area) => isInArea(area, realish(path))));

/** What the owner's shell runs as it starts, bash's files too. zsh prefers a compiled one (.zwc) that is newer. */
const SHELL_STARTUP = [
  ...['.zshenv', '.zprofile', '.zshrc', '.zlogin', '.zlogout'].flatMap((name) => [name, `${name}.zwc`]),
  ...['.bash_profile', '.bash_login', '.profile', '.bashrc'],
];

/**
 * The settings of the programs that quail starts for itself, which name programs in their turn: git's (its `status`
 * runs what `core.fsmonitor` says) and the shell's (the app asks a login shell for the environment, and every command
 * runs in one). Homebrew's git has a file of its own that needs no administrator.
 */
function programSettings(): Area[] {
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_EXEC_PATH, XDG_CONFIG_HOME } = process.env;
  const { BASH_ENV, ZDOTDIR } = process.env;
  // Nothing for a relative path, which is another place in every folder.
  const places = (...paths: (string | undefined)[]) => paths.flatMap((path) => (path?.startsWith('/') ? [path] : []));
  const git = [
    ...[join(homedir(), '.gitconfig'), join(XDG_CONFIG_HOME || join(homedir(), '.config'), 'git')],
    // The last of these is no file: git takes its own programs from that folder.
    ...['/opt/homebrew/etc/gitconfig', ...places(GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_EXEC_PATH)],
  ];
  const shell = [homedir(), ...places(ZDOTDIR)].flatMap((folder) => SHELL_STARTUP.map((name) => join(folder, name)));
  // bash reads the file that BASH_ENV names before it runs a command.
  return [...git, ...shell, ...places(BASH_ENV)].map((path) => ({ path }));
}

/**
 * What quail itself runs from, and the launcher: the whole app when its code is in one, since the package.json there
 * names what starts and Electron lies beside it, or else the folder of its code and the packages beside that.
 */
function ownPrograms(): Area[] {
  const app = /^.*?\.app(?=\/Contents\/)/.exec(codeFolder())?.[0];
  const code = app ? [app] : [codeFolder(), join(codeFolder(), '..', 'node_modules')];
  return [...code, launcherPath()].map((path) => ({ path }));
}

/**
 * What Claude Code's plugins lend quail that says what runs: their list, their commands, whose shell parts run as the
 * owner's own do, without a question, and the files that define their MCP servers.
 */
const pluginSettings = (): Area[] => [
  { path: join(claudePluginsDir(), 'installed_plugins.json') },
  ...discoverPlugins().plugins.flatMap(({ root, mcpFile }) => {
    const files = ['commands', '.claude-plugin', '.mcp.json'].map((name) => ({ path: join(root, name) }));
    return [...files, ...linkedFrom(join(root, 'commands')), ...(mcpFile ? [{ path: mcpFile }] : [])];
  }),
];

/** Where Claude Code installs its plugins. */
const pluginCache = () => join(claudePluginsDir(), 'cache');

/**
 * The same of any plugin in Claude Code's cache, as filters: one may be installed, or get a new version, while a server
 * runs. `settings` is what says what runs; `folders` are those above that, down to the one of a version, which is
 * <marketplace>/<plugin>/<version>. Each name is written out, since a `{3}` in a filter matches nothing, without an error.
 */
function cachedPlugins(): { settings: string; folders: string } {
  const cache = realish(pluginCache()).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const name = '/[^/]+';
  return {
    settings: `(regex ${quoted(`^${cache}${name}${name}${name}/(commands|\\.claude-plugin|\\.mcp\\.json)(/|$)`)})`,
    folders: `(regex ${quoted(`^${cache}(${name})?(${name})?(${name})?$`)})`,
  };
}

/**
 * The folders on PATH that no MCP server changes, since a program put there would be taken for the real one: all but the
 * tools of the project that quail runs in, which installs fill. The app runs quail in the home folder, which is no
 * project: a `.venv/bin` on PATH is then there whatever the owner works on.
 */
function keptPathDirs(): Area[] {
  const folder = process.cwd();
  const isInProject = !sandboxRootProblem(folder);
  const isOpen = (dir: string) => isInProject && isProjectTools(realish(folder), realish(dir));
  return pathEntries().flatMap((path) => (isOpen(path) ? [] : [{ path }]));
}

/** What an MCP server may read but not change: all that decides which programs quail runs outside its sandbox. */
const keptFromServers = (): Area[] => [...ownPrograms(), ...keptPathDirs(), ...programSettings(), ...pluginSettings()];

/**
 * The profile an MCP server runs in, with all it starts: somebody else's program, running as the owner. Everything is
 * open to it but what is private and quail's own (closedToServers), which it can't list, read or change, and what
 * decides which programs quail runs (keptFromServers), which it can't change.
 *
 * The folders above those stay open, but as they are: none is moved, copied whole (`clonefile` gives a readable copy of
 * all that is in one, whatever is closed in there) or exchanged for another. One that isn't there is not made: what a
 * server prepared elsewhere could be moved there with all that is in it, such as a `bin/git` for a folder on PATH. `ps`
 * and `top` run outside, since macOS starts neither in any sandbox and servers look at their processes with them.
 *
 * This stops a server that looks around, not one that is written against quail. Still open to it are the files that
 * what is kept names in its turn (what a git config includes, what a link on PATH leads to, such as Homebrew's
 * programs), a project's own .git/config and tools, the program of a server that runs outside this sandbox, and macOS
 * itself, which starts programs for anyone (`open`, a launch agent). Links are followed as the server starts: what a
 * later one leads to is open, and so is a file for its servers that only the plugin.json of a later plugin names.
 */
export function mcpProfile(): string {
  return inOneLook(() => {
    const [closed, kept] = [closedToServers(), keptFromServers()];
    // The cache stays open itself, but for what cachedPlugins names in it.
    const areas = [...closed, ...kept, { path: pluginCache() }];
    const ways = waysTo(areas.map((area) => ({ ...area, path: resolve(area.path) })));
    const places = [...reallyAt(areas).map(({ path }) => path), ...ways];
    const fixed = [...ways, ...writableAncestors(places, ['/'])].map((path) => `(literal ${quoted(path)})`);
    const plugins = cachedPlugins();
    const listed = (filters: string[]) => [...new Set(filters)].join('\n  ');
    return `(version 1)
(allow default)
(deny file-read* file-write*
  ${listed(reallyAt(closed).map(filterFor))})
(deny file-write*
  ${listed([...reallyAt(kept).map(filterFor), plugins.settings])})
(deny file-write-create file-write-unlink file-clone
  ${listed([...fixed, plugins.folders])})
(allow process-exec* (with no-sandbox) (literal "/bin/ps") (literal "/usr/bin/top"))`;
  });
}

/**
 * Whether a PATH folder is one a sandboxed command could have written a program into: inside the project (its
 * `node_modules/.bin` and `.venv/bin` stay writable, see protectedPathDirs), a temp folder, or a relative entry (which
 * names a folder under wherever the command runs). Then a bare `npm` may be a file the model wrote, so the rerun
 * dialog offers no "don't ask again" (src/agent/rerun.ts).
 */
export function pathRunsFromWritable(cwd: string): boolean {
  const project = realish(cwd);
  const temp = [realish(tmpdir()), '/private/tmp', '/private/var/folders'];
  return (process.env.PATH ?? '').split(':').some((entry) => {
    if (!entry.startsWith('/')) return true;
    const dir = realish(entry);
    return inside(project, dir) || temp.some((t) => inside(t, dir));
  });
}

/**
 * Where a program is that quail starts for itself outside the sandbox: the first of that name on PATH that no command
 * in a sandbox can have written. The project's `.venv/bin` and `node_modules/.bin` are often first on PATH, and a
 * command may write there (protectedPathDirs), so a `git` that it left would run with all that the owner may do.
 *
 * What is on this quail's PATH is closed to its own commands, but for those. Another quail may have another PATH, so
 * nothing in the project, in such a folder of any project, in a temp folder or in a cache counts, nor a relative entry.
 * (`/` holds every program, but no command runs unasked there: sandboxRootProblem.) The path is the real one of its
 * folder: a link in there can't be led elsewhere before the start.
 *
 * Throws like a start of a program that isn't there.
 */
export function trustedProgram(name: string, project: string): string {
  const file = installedProgram(name, { project });
  if (file) return file;
  const passedBy = whyPassedBy(name, { project });
  const problem = `${name} is not on PATH in a folder that is closed to the commands quail runs in its sandbox`;
  throw Object.assign(new Error(passedBy ? `${problem}: ${passedBy}` : problem), { code: 'ENOENT' });
}

/** Where quail looks for a program that it starts for itself. */
interface ProgramSearch {
  /** The project that the program is for. Left out for one that has nothing to do with any (installedProgram). */
  project?: string;
  /** Folders to look in after those on PATH. */
  also?: string[];
}

/** A file that may be run, found by the name of a program. */
interface FoundProgram {
  /** By the real path of its folder. */
  file: string;
  /** The real path at which a command can have written it, where one can: its own, or that of what it leads to. */
  writable?: string;
  /** Whether that is so whatever the project is. */
  isOpenToAll: boolean;
}

/** Those files in the order of the search. */
function* programsCalled(
  name: string,
  { project = process.cwd(), also = [] }: ProgramSearch = {},
): Generator<FoundProgram> {
  const own = sandboxRootProblem(project) ? undefined : realish(project);
  const shared = sharedAreas();
  const isShared = (path: string) => PROJECT_TOOL_BINS.test(dirname(path)) || shared.some((area) => inside(area, path));
  for (const entry of [...(process.env.PATH ?? '/usr/bin:/bin').split(':'), ...also]) {
    if (!entry.startsWith('/') || !mayRun(join(entry, name))) continue;
    const file = join(realish(entry), name);
    const places = [file, realish(file)];
    const open = places.find(isShared);
    const writable = open ?? places.find((path) => own !== undefined && inside(own, path));
    yield { file, writable, isOpenToAll: open !== undefined };
  }
}

/**
 * trustedProgram for one that quail can do without: undefined when there is none. `project` is left out where the
 * program has nothing to do with one, as the server of the models: then it is the folder that quail runs in, which is
 * no better place for a program because of that.
 */
export function installedProgram(name: string, search?: ProgramSearch): string | undefined {
  for (const { file, writable } of programsCalled(name, search)) if (writable === undefined) return file;
  return undefined;
}

/**
 * What the owner is told of the first program of that name that installedProgram passed by, where it found no other:
 * they know it to be there, and "not found" would send them looking for a mistake of their own. Undefined when there is
 * none at all.
 */
export function whyPassedBy(name: string, search?: ProgramSearch): string | undefined {
  for (const { writable, isOpenToAll } of programsCalled(name, search))
    if (writable !== undefined)
      return isOpenToAll
        ? `quail doesn't start ${writable}, because a command could have written it`
        : `quail starts ${writable} only from another folder, because a command could have written it in this project`;
  return undefined;
}

/** The devices sandboxProfile lets every command write: /dev/null, /dev/zero, /dev/dtracehelper, terminals, /dev/fd. */
const DEVICE_WRITES = /^\/dev\/(?:null|zero|dtracehelper)$|^\/dev\/tty|^\/dev\/fd\//;

/**
 * Whether sandboxProfile(cwd) refuses a write to `path` (absolute, as a command printed it): it lies outside every
 * writable area, or in a place that is closed in there (writeAreas). The denial check in src/tools/sandboxdenial.ts
 * uses it to tell a sandbox block from an ordinary permission error inside the project.
 */
export function sandboxBlocksWrite(cwd: string, path: string): boolean {
  // The devices the profile allows (its literal and regex rules), checked by name: realpath would turn /dev/fd/1 into
  // whatever the descriptor is.
  if (DEVICE_WRITES.test(resolve(path))) return false;
  const { writable, denied, fixed, kept } = writeAreas(cwd);
  const p = realish(path);
  const isFixed = [...fixed, ...kept].some((f) => f.toLowerCase() === p.toLowerCase());
  if (isFixed || denied.some((d) => isInArea(d, p))) return true;
  return !writable.some((area) => inside(area, p));
}

/**
 * macOS Seatbelt profile: everything is allowed except file writes outside the project, temp directories and common
 * package-manager caches, writes to PATH folders and to quail's settings and records inside those, a link in the place
 * of one of these areas (writeAreas), any mount (MOUNT_RULES), making another app do the work (LAUNCH_RULES), a copy of
 * a whole folder that holds what is private (wholeCopyRule), and reads of what is private (privateRules). Network stays
 * on (installs need it) unless `offline` (offlineRules), which the egress guard asks for once a conversation has read a
 * secret. Seatbelt applies the last rule that matches, so what is denied in the writable folders comes after the allow
 * list, and what is private comes last of all.
 */
export function sandboxProfile(cwd: string, offline?: Pick<Offline, 'localPorts'>): string {
  return inOneLook(() => writingProfile(writeAreas(cwd), networkRules(offline)));
}

/** The rules for the network of a command: none while it is on. */
const networkRules = (offline?: Pick<Offline, 'localPorts'>): string =>
  offline ? offlineRules(!offline.localPorts.length) : '';

/** The profile for these areas, with the rules for the `network` where it isn't on, and for what is private. */
function writingProfile(
  { writable, denied, fixed, reopened, kept }: WriteAreas,
  network: string,
  privately = privateRules(),
): string {
  const literally = (paths: string[]) => paths.map((path) => `(literal ${quoted(path)})`);
  const rule = (action: string, filters: string[]) =>
    filters.length ? `\n(${action}\n  ${filters.join('\n  ')})` : '';
  const closed = [
    rule('deny file-write*', [...denied.map(filterFor), ...literally(fixed)]),
    rule('allow file-write*', literally(reopened)),
    rule('deny file-write-unlink', literally(kept)),
    // One that isn't there yet may be made, as a folder.
    rule(
      'deny file-write-create',
      literally(kept).map((path) => `(require-all ${path} (vnode-type SYMLINK))`),
    ),
  ].join('');
  return `(version 1)
(allow default)
(deny file-write*)
(allow file-write*
  ${writable.map((path) => filterFor({ path })).join('\n  ')}
  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/dtracehelper")
  (regex #"^/dev/tty") (regex #"^/dev/fd/"))${closed}${MOUNT_RULES}${LAUNCH_RULES}${network}${SEARCH_RULE}${wholeCopyRule()}${privately}`;
}

/**
 * What the folder at `cwd` is when it can't be the project of a sandbox: a sandbox opens all of the project, so with home
 * (or a folder holding it, `/`, or a top-level folder such as /Users) it opens nearly everything. These are the folders
 * that checkpoints refuse to snapshot, compared by real path too. Undefined for a project folder.
 */
export function tooBroadFolder(cwd: string): string | undefined {
  const home = realish(homedir());
  const forms = [resolve(cwd), realish(cwd)];
  const tooBroad = (p: string) => p === '/' || p.split('/').length <= 2 || inside(p, home);
  if (!forms.some(tooBroad)) return;
  return forms.some((p) => p.toLowerCase() === home.toLowerCase())
    ? 'your home folder'
    : `${resolve(cwd)}, a folder above your projects`;
}

/** Why a folder can't be the project for sandboxed auto mode (tooBroadFolder), or undefined when it can. */
export function sandboxRootProblem(cwd: string): string | undefined {
  const where = tooBroadFolder(cwd);
  if (!where) return;
  return `Auto mode won't run commands unasked in ${where}: the sandbox lets commands write anywhere in the project folder, so here they could change almost anything. Run quail in a project folder (cd into it first), or approve each command yourself.`;
}

export const canSandbox = process.platform === 'darwin';

// ── stopping commands ───────────────────────────────────────────────────────

/** How long a stopped command gets to exit after SIGTERM before its whole process group gets SIGKILL. */
export const KILL_GRACE_MS = 2000;
/**
 * The grace period as a shell command, by its path. The guard runs outside the command's sandbox, and PATH may hold a
 * folder the command can write (`.venv/bin`): a `sleep` put there would run without the sandbox. A server's PATH may
 * have none at all.
 */
const GRACE = `/bin/sleep ${KILL_GRACE_MS / 1000}`;

/**
 * How long until quail looks again at a group that the system could not tell about (lookForGroup). The guard stays for
 * that long.
 */
export const LOOK_AGAIN_MS = 1000;

/** Send a signal to a process, or with a negative number to a whole process group; false when it is already gone. */
function sendSignal(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/** Send a signal to a whole process group; false when the group is already gone. */
const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => sendSignal(-pgid, signal);

/**
 * Stop a process group that has lost its guard: SIGTERM now, and SIGKILL after the grace period from a shell that
 * outlives quail, as the guard would have.
 */
function stopUnguarded(pgid: number) {
  if (!signalGroup(pgid, 'SIGTERM')) return;
  const kill = () => signalGroup(pgid, 'SIGKILL');
  try {
    const reaper = spawn(GUARD_SHELL, ['-p', '-c', `${GRACE}; kill -s KILL -- -${pgid}`], {
      detached: true,
      stdio: 'ignore',
    });
    // Without a shell to wait, kill now rather than leave the group running.
    reaper.on('error', kill);
    reaper.unref();
  } catch {
    kill();
  }
}

// ── guarding commands ───────────────────────────────────────────────────────

/**
 * The shell that starts commands and MCP servers and guards them. Its `set -m` works without a terminal, which not
 * every sh's does.
 */
const GUARD_SHELL = '/bin/bash';

/** The descriptor of a guard's pipe to quail, after the command's stdin, stdout and stderr. */
const GUARD_FD = 3;

/**
 * The part of a guard that sends SIGTERM to what is left of the process group $1 once its leader, which got one first,
 * has ended. A leader that is still there after the grace period gets SIGKILL.
 */
const REST_AFTER_LEADER = [
  // `{1..20}` of a tenth of a second: the grace period.
  `for n in {1..${KILL_GRACE_MS / 100}}; do kill -s 0 "$1" || break; /bin/sleep 0.1 ${GUARD_FD}<&-; done`,
  'kill -s KILL "$1"',
  'kill -s TERM -- "-$1"',
];

/**
 * What the guard of a command or MCP server runs, so that it ends with quail however quail ends: an engine that is
 * stuck, crashes or is killed stops nothing itself. The guard waits for quail's word on the process group $1: `leave`
 * to let it be, or `kill` when quail has sent SIGTERM and only the SIGKILL is left to do. Many programs save on the
 * first SIGTERM and end at once on a second, so they get one. When the guard's pipe closes without a word, quail is
 * gone, and the guard does both. The guard's own word, `killed`, tells quail that its work is done: a guard that ends
 * without it was killed.
 *
 * With `leaderFirst` the SIGTERM goes to the leader alone, and to the rest once it has ended. npx, npm exec and uv run
 * stay as the parent of the MCP server they start and pass the signal on, so one to the whole group reached the server
 * twice. Quail's word `rest` says that it has told the leader.
 */
const guardScript = (leaderFirst: boolean) =>
  [
    // A command that stops others by name (`killall bash`) should not take away its own guard.
    'trap "" HUP INT TERM',
    // bash gives up a read after $TMOUT seconds, which would look like a quail that is gone.
    'unset TMOUT',
    `read -r word <&${GUARD_FD}`,
    '[ "$word" = leave ] && exit',
    `[ "$word" ] || kill -s TERM -- "${leaderFirst ? '' : '-'}$1"`,
    ...(leaderFirst ? ['if [ "$word" != kill ]; then', ...REST_AFTER_LEADER, 'fi'] : []),
    // Without the pipe, so that quail hears it at once when the guard is killed while it waits here.
    `${GRACE} ${GUARD_FD}<&-`,
    'kill -s KILL -- "-$1"',
    `echo killed >&${GUARD_FD}`,
  ].join('\n');

/** Sets the variables among its arguments, up to a --, then becomes the command after it. */
const BECOME = [
  'while [ "$1" != -- ]; do export "$1"; shift; done; shift',
  // Its own --: the name of a program may begin with a dash.
  'exec -- "$@"',
];

/**
 * Leaves the guard ($1), then becomes the command (after the --), so the command keeps the process id and exit code
 * quail waits for. `set -m` puts the guard in a process group of its own: the command's group is empty once the command
 * and all it started have ended. The guard is still in the command's session, and a system gives no new process a
 * number that a session has, so while the guard is there the group's number can't become another program's.
 *
 * What bash itself has to say on the way stays out of the command's stderr, which waits as descriptor 4: with `set -m`
 * about one start in a hundred says "child setpgid: Operation not permitted", as the shell and its child both make the
 * new group and one of them comes second.
 */
const START = [
  'exec 4>&2 2>/dev/null',
  // Reached only when bash gives up: it could not start the guard's process, and does not go on to the command.
  `trap 'echo "quail: the command was not started, because the computer can start no more processes. Quit something and try again." >&4' EXIT`,
  // A stop this early ends the shell as it would the command. Without this, bash would run the trap above first.
  `trap 'trap - EXIT TERM; kill -s TERM "$$"' TERM`,
  'set -m',
  // From a subshell that ends, so it is no child of the command: a program may wait for all the children it has.
  `(${GUARD_SHELL} -p -c "$1" quail-guard "$$" </dev/null >/dev/null 4>&- &)`,
  'set +m',
  'trap - EXIT TERM',
  // An exec of its own: with these on the last one, the bash of macOS leaves the program a copy of the pipe.
  `exec 2>&4 4>&- ${GUARD_FD}<&-`,
  'shift',
  ...BECOME,
].join('\n');

/**
 * What there is of a process group. EPERM, `unsure`, is what the system says of processes that quail may not signal
 * (sudo). macOS also says it of the last processes of a group that ended together, until the system has cleared them
 * away: of a test runner that kills its workers and exits.
 */
function lookForGroup(pgid: number): 'alive' | 'unsure' | 'gone' {
  try {
    process.kill(-pgid, 0);
    return 'alive';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'unsure' : 'gone';
  }
}

/**
 * The processes of one command or MCP server: itself and all it started, also what it left behind. Their group's
 * number is only safe to signal while the guard is there, so every stop goes through here.
 */
export class CommandGroup {
  /** `over`: its processes have ended or were let go, so its number may be another program's: never use it again. */
  private state: 'guarded' | 'stopping' | 'over' = 'guarded';
  /** The guard has sent the SIGKILL, so the number is no longer the group's. */
  private killed = false;
  /** quail's own SIGKILL, for a guard that sends none: a command can freeze its guard. */
  private lastResort?: NodeJS.Timeout;
  /** The next look at a group that may be gone, so its guard doesn't stay until somebody asks. */
  private nextLook?: NodeJS.Timeout;

  constructor(
    private pgid: number,
    private guard: Socket,
    private leaderFirst = false,
  ) {
    guard.on('error', () => {});
    guard.on('data', () => (this.killed = true));
    guard.on('close', () => this.guardEnded());
    // The pipe is open for as long as the command runs; it never keeps quail open by itself.
    guard.unref();
  }

  /** Whether one of its processes still runs. When none does, the guard goes too. */
  alive(): boolean {
    if (this.state === 'over') return false;
    const found = lookForGroup(this.pgid);
    if (found === 'gone') {
      this.leave();
      this.state = 'over';
    }
    if (found === 'unsure') this.lookAgain();
    return found !== 'gone';
  }

  private lookAgain() {
    this.nextLook ??= setTimeout(() => {
      this.nextLook = undefined;
      this.alive();
    }, LOOK_AGAIN_MS).unref();
  }

  /**
   * Stop all its processes: SIGTERM now, and SIGKILL from the guard after the grace period, so a process that ignores
   * SIGTERM can't outlive the stop, nor quail. With `leaderFirst` the guard tells the others, unless the leader has
   * ended already (guardScript). False when there is nothing to stop.
   */
  stop(): boolean {
    if (this.state === 'guarded') {
      const leaderTold = this.leaderFirst && sendSignal(this.pgid, 'SIGTERM');
      if (leaderTold || signalGroup(this.pgid, 'SIGTERM')) {
        this.state = 'stopping';
        this.guard.end(leaderTold ? 'rest\n' : 'kill\n');
        this.killLater(leaderTold ? 2 : 1);
        // One that may not be signalled keeps its guard for as long as it runs.
      } else this.alive();
    }
    return this.state === 'stopping';
  }

  /** Quail is done with it: the guard goes, and what still runs is left alone. A stop that has begun goes on. */
  leave() {
    if (this.state !== 'guarded') return;
    this.guard.end('leave\n');
    this.state = 'over';
  }

  /**
   * A guard that ends without a word from either side was killed: fail closed and end the group. Its number is the
   * group's for as long as one of its processes runs, and a system comes back to a number that is free only after all
   * the others.
   */
  private guardEnded() {
    if (this.state === 'guarded') {
      this.state = 'stopping';
      stopUnguarded(this.pgid);
      this.killLater();
      return;
    }
    clearTimeout(this.lastResort);
    this.kill();
    this.state = 'over';
  }

  /**
   * Has quail send the SIGKILL itself soon after the guard, or the shell that stands in for it, should have: after so
   * many grace periods, each with half a second to spare.
   */
  private killLater(periods = 1) {
    // Not from the timer itself: after quail was stuck it may come before the guard's word, which is already there.
    this.lastResort = setTimeout(() => setImmediate(() => this.kill()), periods * (KILL_GRACE_MS + 500)).unref();
  }

  private kill() {
    if (this.state === 'stopping' && !this.killed) signalGroup(this.pgid, 'SIGKILL');
  }
}

// ── programs without quail's permissions ────────────────────────────────────

/** The folder of the code that runs: that of the bundle, or src/ when quail runs from its sources. */
const codeFolder = () => dirname(fileURLToPath(import.meta.url));

/**
 * Where the launcher is that starts a program without quail's permissions (native/quail-disclaim.c): beside the bundle,
 * or in dist/ when quail runs from its sources. QUAIL_DISCLAIM_BIN is for tests: when set, it names another.
 */
function launcherPath(): string {
  const beside = join(codeFolder(), 'quail-disclaim');
  const built = join(codeFolder(), '..', 'dist', 'quail-disclaim');
  return process.env.QUAIL_DISCLAIM_BIN || (existsSync(beside) ? beside : built);
}

/** Whether the launcher is there to be run; without it no program with `ownPermissions` can start. */
export const hasLauncher = (): boolean => startProblem(launcherPath()) === undefined;

/** The exit code of the launcher when this macOS can't start a program without quail's permissions. */
export const CANT_DISCLAIM = 126;

/** What a program may be kept away from; both only on a Mac. */
interface Confining {
  /**
   * Makes the program answer to macOS for itself: it gets none of the permissions that quail, or the terminal quail is
   * in, was given (Full Disk Access, the calendar, the screen).
   */
  ownPermissions?: boolean;
  /** The sandbox profile it runs in, with all it starts (mcpProfile). */
  profile?: string;
}

/**
 * The words that go before a program to confine it. A quail that is itself in quail's sandbox can give it no other
 * (isInQuailsSandbox): the program is then in that one.
 */
function confining({ ownPermissions, profile }: Confining): string[] {
  if (!canSandbox) return [];
  return [
    ...(profile !== undefined && !isInQuailsSandbox() ? [SANDBOX_EXEC, '-p', profile] : []),
    ...(ownPermissions ? [launcherPath()] : []),
  ];
}

/** A program started by spawnGuarded. */
export interface GuardedProcess {
  /** Its `close` event also waits for the guard, so use onEnded. */
  child: ChildProcessByStdio<Writable | null, Readable, Readable>;
  /** Its processes; undefined when it failed to start. The caller stops or leaves them once it has ended. */
  group: CommandGroup | undefined;
  /** Calls `then` with the exit code or signal once it has ended and its output has been read (whenEnded). */
  onEnded: (then: (code: number | null, signal: NodeJS.Signals | null) => void) => void;
}

/**
 * Start a program as the leader of its own process group, so a stop reaches every process it starts, and with a guard
 * that stops the group when quail is gone (guardScript). One that can't be started gives the child an `error` event, as
 * with Node's own spawn. One that is to be confined and can't be is never started: what should confine it then ends with
 * an exit code of its own.
 */
export function spawnGuarded(
  command: string,
  args: string[],
  o: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    stdin?: 'pipe' | 'ignore';
    /** Stops the program itself first, and what it started once it has ended: for one that may pass the signal on. */
    leaderFirst?: boolean;
  } & Confining,
): GuardedProcess {
  const before = confining(o);
  // macOS takes these from a program of its own such as the shell, which sets them again.
  const kept = Object.entries(o.env).flatMap(([name, value]) => (/^DYLD_\w+$/.test(name) ? [`${name}=${value}`] : []));
  // -p: bash leaves BASH_ENV and the functions in the environment to the program.
  const guard = guardScript(!!o.leaderFirst);
  // What is confined gets them from a shell of its own instead, after the words that confine it: sandbox-exec is such a
  // program too, and a library that a server names in them must not be loaded into the launcher, which still has quail's
  // permissions.
  const again =
    before.length && kept.length ? [GUARD_SHELL, '-p', '-c', BECOME.join('\n'), 'quail', ...kept, '--'] : [];
  const words = [...before, ...again, command, ...args];
  const start = [GUARD_SHELL, '-p', '-c', START, 'quail', guard, ...(again.length ? [] : kept), '--', ...words];
  // A program that can't be started is asked for by itself, for Node's own error: bash's words would name bash. Never one
  // that is to be confined: it may be there by now.
  const alone = !before.length && startProblem(command, o.env.PATH, o.cwd) !== undefined;
  const [file, ...rest] = alone ? [command, ...args] : start;
  const child = spawn(file!, rest, {
    cwd: o.cwd,
    detached: true,
    env: o.env,
    stdio: [o.stdin ?? 'ignore', 'pipe', 'pipe', 'pipe'],
    // A stdin chosen at run time defeats spawn's overloads; stdout and stderr are always pipes.
  }) as ChildProcessByStdio<Writable | null, Readable, Readable>;
  const pipe = child.stdio[GUARD_FD] as unknown as Socket;
  const group = child.pid ? new CommandGroup(child.pid, pipe, o.leaderFirst) : undefined;
  return { child, group, onEnded: whenEnded(child, group) };
}

/** How often quail looks whether a command that has ended left a process of its own, in ms. */
const LOOK_MS = 50;
/** How often quail reads on when there still was something to read, before it takes the rest for a daemon's. */
const LAST_READS = 10;

/**
 * GuardedProcess.onEnded. A command has ended when its program has and its output is closed. A daemon it started may
 * keep the output open for as long as it lives. It has a session of its own, so no stop reaches it either: once none of
 * the command's own processes is left, quail reads what is in the pipes and waits no longer.
 */
function whenEnded(child: GuardedProcess['child'], group: CommandGroup | undefined): GuardedProcess['onEnded'] {
  const outputs = [child.stdout, child.stderr];
  const waiting: Parameters<GuardedProcess['onEnded']>[0][] = [];
  let open = 1 + outputs.length;
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    for (const then of waiting) then(child.exitCode, child.signalCode);
  };
  const closed = () => {
    if (--open === 0) end();
  };
  const look = () => {
    setTimeout(() => {
      if (over) return;
      if (group?.alive()) return look();
      void readRest(outputs).then(() => {
        if (!over) for (const output of outputs) leaveOpen(output);
        end();
      });
    }, LOOK_MS);
  };
  return (then) => {
    // An MCP server's end is its owner's to see: only a command that is waited for is looked after.
    if (waiting.push(then) > 1) return;
    child.on('exit', () => {
      closed();
      if (!over) look();
    });
    for (const output of outputs) output.on('close', closed);
  };
}

/**
 * Waits until what is in the pipes has gone to their readers. Node reads a pipe empty each time it comes to it, also
 * after quail was busy, so once it has come to them and found nothing, all that was written before has been read. A
 * daemon that writes all the time ends the wait too.
 */
async function readRest(outputs: Readable[]): Promise<void> {
  for (let n = 0; n < LAST_READS; n++) {
    let read = false;
    const heard = () => {
      read = true;
    };
    for (const output of outputs) output.on('data', heard);
    // Timers run before the pipes are read, and setImmediate after.
    await new Promise<void>((resolve) => setTimeout(() => setImmediate(resolve), 20));
    for (const output of outputs) output.off('data', heard);
    if (!read) return;
  }
}

/**
 * Lets a daemon keep the output it was given: a closed pipe would end it at its next word. What it writes is thrown
 * away, and quail can quit. The listeners go, since they would keep the command and all it wrote for as long as the
 * daemon lives.
 */
function leaveOpen(output: Readable) {
  output.removeAllListeners('data');
  output.removeAllListeners('close');
  output.resume();
  (output as Socket).unref();
}

// ── a quail in quail's sandbox ──────────────────────────────────────────────

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';

/** Set for every command that quail starts in a sandbox, so that a quail it starts knows whose sandbox it is in. */
const IN_SANDBOX = 'QUAIL_IN_SANDBOX';

/** Whether macOS refused this process a profile of its own; asked once, since no process leaves its sandbox. */
let isRefusedProfile: boolean | undefined;

/**
 * Whether this quail runs in the sandbox of another (`quail -p` or quail's own tests, started by a command in auto
 * mode). macOS applies no second profile in there but the very same one. A command that only reads then runs as it is:
 * the sandbox it is in holds it already, as it does the command that started this quail. So does what confinement() is
 * for. Whether that sandbox has the network is not known here, so a command that has to be offline doesn't run
 * (sandboxWords), nor does a language server (src/lsp/client.ts).
 *
 * The variable alone proves nothing, since an app that a command opened has it and no sandbox. In a sandbox that isn't
 * quail's nothing is known to be closed, so there the command fails.
 */
export const isInQuailsSandbox = (): boolean => !!process.env[IN_SANDBOX] && refusesProfiles();

/**
 * Why quail can't do `what`, for which it needs confinement(): a clause for the owner when this quail runs in a sandbox
 * that isn't quail's, where that starts nothing. Undefined elsewhere.
 */
export const stoppedByAnotherSandbox = (what: string): string | undefined =>
  canSandbox && !process.env[IN_SANDBOX] && refusesProfiles()
    ? `quail runs in another program's sandbox, where it can't ${what}`
    : undefined;

function refusesProfiles(): boolean {
  isRefusedProfile ??= /sandbox_apply: Operation not permitted/.test(
    spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' }).stderr,
  );
  return isRefusedProfile;
}

/** What starts a program in a sandbox: the words that go before its own, and variables for it. */
export interface Confinement {
  words: string[];
  env: Record<string, string>;
}

/**
 * What puts a program in the sandbox of a command of the project at `cwd` (sandboxProfile), with `also` as folders that
 * it may write in as well. It is for a program of quail's own that starts what the project names, or could: git, when it
 * fills a worktree with files (src/git/worktree.ts) or looks into the project's (src/git/ask.ts), a language server
 * (src/lsp/client.ts), and the Python of the voice (src/voice/tts.ts). So a program that a command planted can do there
 * what the command could.
 *
 * With `isOffline` it reaches nothing outside this Mac, nor a server on it. That is for all that needs no network: the
 * conversation may have read a secret, and its commands are offline then.
 *
 * All these folders are given by their real paths, and it throws when one of them isn't there: a command can put a link
 * in its place, and the sandbox would open the folder that the link leads to. A link that comes later opens nothing, as
 * macOS goes by the real path of each write. With `keepsProject` the program can't put one in the place of `cwd`.
 *
 * Nothing where there is no sandbox. Nothing either when this quail is in quail's own already (isInQuailsSandbox): that
 * one holds the program too, but may have the network, whatever `isOffline` says. In a sandbox that isn't quail's the
 * program fails to start.
 */
export function confinement(
  cwd: string,
  also: string[],
  { isOffline = false, keepsProject = false } = {},
): Confinement {
  if (!canSandbox || isInQuailsSandbox()) return { words: [], env: {} };
  // In one look: a link that came after a first one would be followed by the second, which finds what to open.
  const profile = inOneLook(() => {
    for (const path of [cwd, ...also]) {
      const problem = linkProblem(path);
      if (problem) throw new Error(problem);
    }
    const areas = findWriteAreas(cwd, { also, keepsProject });
    return writingProfile(areas, isOffline ? offlineRules(false) : '');
  });
  return { words: [SANDBOX_EXEC, '-p', profile], env: { [IN_SANDBOX]: '1' } };
}

// ── spawning ────────────────────────────────────────────────────────────────

/** The longest delay a Node timer takes (about 24 days). Asked for more, setTimeout fires after 1 ms instead. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Options for spawnSandboxed. */
export interface SandboxedOptions {
  cwd: string;
  /** What the shell gets after the command: `$0`, then the positional parameters `$1`… */
  args?: string[];
  /**
   * Run inside sandboxProfile(cwd), or with `'reads'` in readingProfile(cwd) (see isInQuailsSandbox too); ignored
   * where canSandbox is false.
   */
  sandbox?: boolean | 'reads';
  /** With sandbox: the network off as well (see offlineRules). */
  offline?: Pick<Offline, 'localPorts'>;
  /**
   * With `'reads'`: the folder that the command's git runs in, or undefined for one that starts no git
   * (gitStartFolder in src/tools/classify.ts). Without it git can fail, as it isn't told what it can't write
   * (src/git/readingstart.ts).
   */
  gitFolder?: string;
  /** Variables set over quail's own environment. */
  env?: Record<string, string>;
  /** Stops the command's process group when it aborts. */
  signal?: AbortSignal;
  /** Stops the command's process group after this long, or after MAX_TIMER_MS when that is sooner. */
  timeoutMs?: number;
  /** 'pipe' when the caller writes the command's stdin (hooks get a JSON payload); 'ignore' by default. */
  stdin?: 'pipe' | 'ignore';
}

/** A started command and why quail stopped it, if it did. */
export interface SandboxedRun extends GuardedProcess {
  /** The timeout fired (it stays true even if an abort follows). */
  readonly timedOut: boolean;
  /** The latest reason quail stopped the command. */
  readonly stoppedFor: 'timeout' | 'abort' | undefined;
}

/** The words that go before a command to put it in the sandbox it was given; none where it has no sandbox. */
function sandboxWords({ cwd, sandbox, offline }: SandboxedOptions): string[] {
  if (!sandbox || !canSandbox) return [];
  if (sandbox === 'reads' && !offline && isInQuailsSandbox()) return [];
  const profile = sandbox === 'reads' ? readingProfile(cwd, offline) : sandboxProfile(cwd, offline);
  return [SANDBOX_EXEC, '-p', profile];
}

/**
 * Removes the folder at `path` when it is there, in the sandbox that `words` start a program in: a command can still
 * exchange what is in there for links, and quail itself would follow one that came after its look.
 */
function removeConfined(words: string[], path: string) {
  if (!existsSync(path)) return;
  const [program, ...args] = [...words, '/bin/rm', '-rf', path];
  // It goes on when quail quits.
  spawn(program!, args, { detached: true, stdio: 'ignore' })
    .on('error', () => {})
    .unref();
}

/**
 * Start `$SHELL -c command` (wrapped in sandbox-exec when sandboxed) with a process group and a guard of its own
 * (spawnGuarded). A timeout or abort stops the group with SIGTERM, then SIGKILL after the grace period; the timer and
 * abort listener are removed once the command ends or fails to start. Its stdout and stderr deliver UTF-8 text, not
 * buffers. With `'reads'` and a `gitFolder` git gets settings of its own, and git-lfs a store in a temp folder, which
 * goes with the command (src/git/readingstart.ts). That takes two short programs more, about 9 ms, so no other command
 * has it.
 */
export function spawnSandboxed(command: string, o: SandboxedOptions): SandboxedRun {
  const shell = process.env.SHELL || '/bin/bash';
  const sandboxed = sandboxWords(o);
  const env = childEnv(sandboxed.length ? { ...o.env, [IN_SANDBOX]: '1' } : o.env);
  const gitFolder = canSandbox && o.sandbox === 'reads' ? o.gitFolder : undefined;
  const lfsStore = gitFolder ? join(tmpdir(), `quail-lfs-${randomUUID()}`) : undefined;
  const reading =
    gitFolder && lfsStore ? readingStart(lfsStore, gitFolder, { env, isOffline: !!o.offline }) : undefined;
  Object.assign(env, reading?.env);
  const [program, ...args] = [...sandboxed, ...(reading?.words ?? []), shell, '-c', command, ...(o.args ?? [])];
  const { child, group, onEnded } = spawnGuarded(program!, args, { cwd: o.cwd, env, stdin: o.stdin });
  // One decoder per pipe: 'data' then delivers text, and a multi-byte character that a chunk boundary splits comes
  // through whole. Decoding each chunk on its own turned both halves into U+FFFD (é, ✓ and emoji in long output).
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  let timedOut = false;
  let stoppedFor: SandboxedRun['stoppedFor'];
  const stop = (why: 'timeout' | 'abort') => {
    // It has ended by itself, and quail only reads the last of its output: the result is its own.
    if ((child.exitCode ?? child.signalCode) !== null && !group?.alive()) return;
    stoppedFor = why;
    if (why === 'timeout') timedOut = true;
    group?.stop();
  };
  const timer =
    o.timeoutMs === undefined ? undefined : setTimeout(() => stop('timeout'), Math.min(o.timeoutMs, MAX_TIMER_MS));
  const onAbort = () => stop('abort');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  // A signal that fired before now tells its new listeners nothing.
  if (o.signal?.aborted) onAbort();
  const done = () => {
    clearTimeout(timer);
    o.signal?.removeEventListener('abort', onAbort);
    if (lfsStore) removeConfined(sandboxed, lfsStore);
  };
  child.on('error', done);
  onEnded(done);
  return {
    child,
    group,
    onEnded,
    get timedOut() {
      return timedOut;
    },
    get stoppedFor() {
      return stoppedFor;
    },
  };
}
