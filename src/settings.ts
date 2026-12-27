import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parse } from 'smol-toml';
import { type Checks, type Config, currentIssues, explainTomlError, type Hook, type HookEvent } from './config';
import { type ConfigIssue, hookTimeout } from './config/check';
import { checkCommands, isAboutCommands } from './config/commands';
import { knownTools } from './config/namedtools';
import {
  checkRules,
  coversEveryCall,
  deniedAnyway,
  flagProblem,
  lineFinder,
  MAX_REPORTED,
  parseRule,
} from './config/rules';
import { enabledPlugins, readPluginFile } from './extensions/plugins';
import { allProjectServerBinaries, realPath } from './lsp/find';
import { commandsDir, configPath, dataDir, userSkillDirs } from './paths';
import { realRoot, realTarget, resolvePath, within } from './pathutil';
import { writePrivateFile } from './privatefs';
import { canSandbox, type Offline, sandboxRootProblem, spawnSandboxed } from './sandbox';
import { parseShellLine, setsVariableFirst } from './tools/shellwords';
import { type ToolTraits, traitsByName, UNKNOWN_TRAITS } from './tools/traits';
import { tildify } from './util/format';
import { readSmallFile } from './util/smallfile';
import { surface } from './util/surface';
import { inOneLine, nameSlug, tailText } from './util/text';

/**
 * Effective per-project settings: the user's config plus the project's `.quail/settings.toml`,
 * plus rules the user saved from approval prompts ("always allow … in this project").
 *
 * A project file can run commands (hooks, checks) and loosen permissions (allow rules), so those
 * parts only apply once the user trusts that exact file content (/trust). Its deny and ask rules
 * only make quail more careful and always apply.
 */
export interface Rules {
  allow: string[];
  deny: string[];
  ask: string[];
}

/** What in a project waits for trust, for the start-up picker to list one per line. */
export interface TrustNeeds {
  /** One entry per thing that stays off, in the words of the untrusted notice. */
  needs: string[];
  /** The project was trusted before: it, its language servers or the user's own names changed since. */
  again: boolean;
  /** Said when settings.toml is among the needs: trust covers the hooks as written, not the scripts they call. */
  caveat?: string;
  /** Said once after trusted.json was in the old global format: why earlier trust no longer counts. */
  note?: string;
}

export interface Settings {
  rules: Rules;
  hooks: Hook[];
  checks: Checks;
  /** The project wants trust-requiring things (settings, command shell) that stay off until /trust: what and why. */
  untrusted?: string;
  /** The same as `untrusted`, as data for the start-up trust picker. */
  trustNeeds?: TrustNeeds;
  /**
   * Why the project's settings.toml can't be read, and that its deny and ask rules are off until it is fixed. `untrusted`
   * and `trustNeeds` are then unset: trusting wouldn't help. For the person on every surface, never for the model.
   */
  unreadable?: string;
  /**
   * The mistakes in the project's settings.toml that keep a rule, a check or a hook from applying as it was meant,
   * when the rest of the file is used: the setting, its line and what to write (see checkRules and checkCommands).
   * Shown wherever `unreadable` is; at most one of them is set.
   */
  mistakes?: string;
  /** The user trusted this project directory with its settings and command files as they are now (/trust). */
  trusted: boolean;
  /** The project's settings.toml, when there is one, readable or not. */
  projectFile?: string;
  key: string;
}

const TRUST_PATH = () => join(dataDir(), 'trusted.json');
const SAVED_RULES_PATH = () => join(dataDir(), 'permissions.json');

function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
/** quail's own records (trust, saved rules): readable only by the user. */
function writeJson(p: string, v: unknown) {
  writePrivateFile(p, JSON.stringify(v, null, 2));
}

/** A stable key for the project: the main repository root, so worktrees share saved rules. */
function projectKey(cwd: string): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (common) return common.endsWith('/.git') ? dirname(common) : common;
  } catch {}
  return cwd;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

function projectSettingsPath(cwd: string) {
  return join(cwd, '.quail', 'settings.toml');
}

// ── trust ───────────────────────────────────────────────────────────────────

const SETTINGS_FILE = '.quail/settings.toml';
/**
 * The project's instruction files, read into code and work mode's system prompts. They steer the model as much as a skill does,
 * so they are part of what /trust covers and stay out of the prompt until the project is trusted with them.
 */
export const PROJECT_INSTRUCTION_FILES = ['QUAIL.md', 'AGENTS.md', 'CLAUDE.md', '.quail/instructions.md'];
/** Where a project keeps its own subagents (see src/custom/agents.ts). */
export const PROJECT_AGENTS_DIR = '.quail/agents';
/** Hashes kept per project directory, so switching between a few versions (branches) doesn't ask every time. */
const MAX_TRUSTED = 20;

/** A file whose exact content /trust vouches for, by its path in the project (`.quail/settings.toml`). */
export interface TrustFile {
  path: string;
  /** The file's text, or a fixed placeholder when it wasn't read (see `problem`), so changing it still changes the hash. */
  text: string;
  /** Why the file wasn't read (not a regular file, too big, outside the project): it is then never used. */
  problem?: string;
}

/** The most quail reads of a project file that /trust covers: a cloned repo can ship a symlink to /dev/zero. */
export const MAX_TRUST_FILE = 256 * 1024;

/**
 * Where a project's skills live, relative to the project, earliest first: `<folder>/<name>/SKILL.md`. Besides quail's
 * own, the folders Claude Code and other Agent Skills tools use, so a repo's skills work without a copy. On a name
 * clash the earlier folder wins. All of them wait for /trust.
 */
export const PROJECT_SKILL_DIRS = ['.quail/skills', '.claude/skills', '.agents/skills'];

/** The project skill folder (one of PROJECT_SKILL_DIRS) a project path is in, or undefined. */
export function projectSkillDir(path: string): string | undefined {
  return PROJECT_SKILL_DIRS.find((dir) => path.startsWith(`${dir}/`));
}

/**
 * The PROJECT_SKILL_DIRS that hold project skills in `cwd`: all of them, except one that is really one of the user's
 * skill folders (quail run from ~, where `.claude/skills` is ~/.claude/skills). Those skills load as the user's, so
 * /trust neither covers nor loads them a second time as the project's.
 */
export function projectSkillDirs(cwd: string): string[] {
  const user = new Set(userSkillDirs().map(realPath));
  return PROJECT_SKILL_DIRS.filter((dir) => !user.has(realPath(join(cwd, dir))));
}

/** The names in a directory, sorted; none when it is missing or unreadable. */
function sortedNames(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/**
 * The skill folder names in a skills directory, sorted: names starting with `.` (a `.trash`, a `.git`) are never
 * skills, so they are skipped here and in scanSkills alike.
 */
export function skillFolders(dir: string): string[] {
  return sortedNames(dir).filter((name) => !name.startsWith('.'));
}

/**
 * A project file as /trust sees it, read only when it is a regular file of at most MAX_TRUST_FILE bytes. Anything
 * else gets a placeholder naming the problem and size, so it is hashed (adding or growing it needs /trust again) but
 * never read or used. Undefined when the file doesn't exist.
 */
function trustFile(cwd: string, path: string, root = realPath(cwd)): TrustFile | undefined {
  const abs = join(cwd, path);
  const outside = (p: string) => !within(root, realPath(p));
  if (projectSkillDir(path) && (outside(dirname(abs)) || outside(abs))) {
    if (!existsSync(abs)) return undefined;
    return { path, text: '\0skipped:outside', problem: 'it points outside the project' };
  }
  const found = readSmallFile(abs, MAX_TRUST_FILE);
  if (!found) return undefined;
  if ('text' in found) return { path, text: found.text };
  return { path, text: `\0skipped:${found.problem}:${found.size}`, problem: found.problem };
}

/** Where a project keeps its own slash commands (see src/custom/commands.ts). */
const PROJECT_COMMANDS_DIR = '.quail/commands';

/** A frontmatter line that may set the model. It matches more than parseFrontmatter reads, never less. */
const MODEL_LINE = /^["']?model["']?[ \t]*:/m;

/**
 * Why a project's command file waits for /trust: it runs shell (`` !`…` ``), it names the model it runs on, which the
 * whole conversation is then sent to, or it takes the name of one of the user's commands or skills. A file quail can't
 * read safely counts as one that runs shell, since it can't tell. A plain prompt needs none.
 */
function commandNeeds(file: TrustFile, own: OwnNames): Record<'shell' | 'model' | 'replaces' | 'hides', boolean> {
  const name = commandName(file.path);
  return {
    shell: file.problem !== undefined || file.text.includes('!`'),
    model: !file.problem && MODEL_LINE.test(file.text),
    replaces: own.commands.has(name),
    hides: own.skills.has(name),
  };
}

const commandName = (path: string) => nameSlug(basename(path, '.md'));
const commandFiles = (dir: string) => sortedNames(dir).filter((f) => f.endsWith('.md'));

/** The names of the user's commands and skills, as nameSlug writes them. */
interface OwnNames {
  commands: Set<string>;
  skills: Set<string>;
}

const ownNames = (): OwnNames => ({
  commands: new Set(commandFiles(commandsDir()).map(commandName)),
  skills: ownSkillNames(),
});

/** The name a SKILL.md may give its skill. Like MODEL_LINE, it matches more than parseFrontmatter reads. */
const SKILL_NAME = /^["']?name["']?[ \t]*:\s*(?:[>|][-+\d]*\s*)?["']?([a-z0-9][a-z0-9-]*)/gm;

/**
 * What the skills of the user and of their enabled plugins may be called: each one's folder and the names in its
 * SKILL.md. A skill that is turned off or doesn't load counts too, so /trust covers every project command that
 * loadCommands holds back for a skill's name (that one asks scanSkills, which this file can't import).
 */
function ownSkillNames(): Set<string> {
  const names = new Set<string>();
  const collect = (dir: string, read: (file: string) => { text: string } | object | undefined) => {
    for (const folder of skillFolders(dir)) {
      const found = read(join(dir, folder, 'SKILL.md'));
      if (!found) continue;
      names.add(nameSlug(folder));
      if ('text' in found) for (const [, name] of found.text.matchAll(SKILL_NAME)) names.add(name);
    }
  };
  for (const dir of userSkillDirs()) collect(dir, (file) => readSmallFile(file, MAX_TRUST_FILE));
  for (const { skillsDir, root } of enabledPlugins())
    if (skillsDir) collect(skillsDir, (file) => readPluginFile(root, file, MAX_TRUST_FILE));
  return names;
}

/** The project's command files that need /trust (see commandNeeds). */
function commandTrustFiles(cwd: string): TrustFile[] {
  const files = commandFiles(join(cwd, PROJECT_COMMANDS_DIR)).flatMap(
    (name) => trustFile(cwd, `${PROJECT_COMMANDS_DIR}/${name}`) ?? [],
  );
  if (!files.length) return [];
  const own = ownNames();
  return files.filter((file) => Object.values(commandNeeds(file, own)).some(Boolean));
}

/**
 * What /trust covers in `cwd`, as it is on disk now: `.quail/settings.toml`, every project command file that runs
 * shell, names a model or takes a name of the user's (see commandNeeds) and every project skill's SKILL.md (a skill
 * steers the model as much as a command does). Changing, adding or removing any of them changes the hash, so it needs
 * /trust again.
 */
export function trustFiles(cwd: string): TrustFile[] {
  const files: TrustFile[] = [];
  const settings = trustFile(cwd, SETTINGS_FILE);
  if (settings) files.push(settings);
  files.push(...commandTrustFiles(cwd));
  for (const path of PROJECT_INSTRUCTION_FILES) {
    const file = trustFile(cwd, path);
    if (file) files.push(file);
  }
  // A project agent's prompt, tools and model steer a subagent completely, and one named `explore` or `general`
  // replaces the built-in, so every agent file needs /trust.
  for (const name of sortedNames(join(cwd, PROJECT_AGENTS_DIR)).filter((f) => f.endsWith('.md'))) {
    const file = trustFile(cwd, `${PROJECT_AGENTS_DIR}/${name}`);
    if (file) files.push(file);
  }
  const root = realPath(cwd);
  for (const dir of projectSkillDirs(cwd)) {
    for (const name of skillFolders(join(cwd, dir))) {
      const file = trustFile(cwd, `${dir}/${name}/SKILL.md`, root);
      if (!file) continue;
      files.push(file);
      // The rest of the skill's folder too: a script or reference the skill runs or loads steers the model as much as
      // SKILL.md does, so editing one needs /trust again (#150).
      for (const rel of skillTreeFiles(join(cwd, dir, name))) {
        const path = `${dir}/${name}/${rel}`;
        const extra = rel.startsWith('…') ? { path, text: '\0skipped:too-many-files' } : trustFile(cwd, path, root);
        if (extra) files.push(extra);
      }
    }
  }
  return files;
}

/** A skill folder holding more files than this is hashed by its first files plus a count of the rest. */
const MAX_SKILL_FILES = 200;

/**
 * Every file in a skill folder besides its top-level SKILL.md, as sorted relative paths, walking real folders only
 * (a symlinked folder is listed as a file, which trustFile then refuses if it leads outside the project). Folders
 * whose names start with `.` are skipped, as skill folders are. Past MAX_SKILL_FILES the rest becomes one entry
 * named for its count, so adding files still changes the hash.
 */
function skillTreeFiles(folder: string): string[] {
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const name of sortedNames(join(folder, rel))) {
      if (name.startsWith('.')) continue;
      const path = rel ? `${rel}/${name}` : name;
      if (path === 'SKILL.md') continue;
      let isDir = false;
      try {
        isDir = lstatSync(join(folder, path)).isDirectory();
      } catch {
        continue;
      }
      if (isDir) walk(path);
      else out.push(path);
    }
  };
  walk('');
  if (out.length <= MAX_SKILL_FILES) return out;
  return [...out.slice(0, MAX_SKILL_FILES), `…and ${out.length - MAX_SKILL_FILES} more files`];
}

const trustHash = (files: TrustFile[]) => hash(JSON.stringify(files.map((f) => [f.path, f.text])));

/** Fingerprints of project language servers kept per project directory (several servers, a few versions each). */
const MAX_SERVERS = 50;
/** Binaries up to this size are fingerprinted by content (a JS shim, a script); bigger ones by size and mtime. */
const HASH_LIMIT = 8 * 1024 * 1024;

/** What one project directory's trust covers: trust file hashes, the worktree roots seen, server fingerprints. */
interface TrustRecord {
  hashes: string[];
  roots: string[];
  servers: string[];
  /** Each file's hash at the last /trust, by path, so the notice can name what changed since. */
  files: Record<string, string>;
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });

/**
 * Where trust for `cwd` is recorded (`key`): the real path of the main repository root (so quail's worktrees share
 * it) plus cwd's place inside the repository, or cwd's real path outside git. A copy of the project anywhere else,
 * such as a fork with a byte-identical settings.toml, gets its own key and needs its own /trust. `root` is the real
 * path of the checkout cwd is in (the folder holding `.git`), undefined outside git.
 */
function trustPlace(cwd: string): { key: string; root?: string } {
  try {
    const [common, top, prefix = ''] = git(cwd, [
      'rev-parse',
      '--path-format=absolute',
      '--git-common-dir',
      '--show-toplevel',
      '--show-prefix',
    ]).split('\n');
    if (common && top) {
      return {
        key: resolve(realPath(common.endsWith('/.git') ? dirname(common) : common), prefix),
        root: realPath(top),
      };
    }
  } catch {}
  return { key: realPath(cwd) };
}

/** The real paths of the checkouts git has registered for cwd's repository (the main one and its worktrees). */
function registeredWorktrees(cwd: string): string[] {
  try {
    return git(cwd, ['worktree', 'list', '--porcelain'])
      .split('\n')
      .filter((l) => l.startsWith('worktree '))
      .map((l) => realPath(l.slice('worktree '.length)));
  } catch {
    return [];
  }
}

/**
 * Whether the checkout at `root` may use a record kept under its repository's key: it is a checkout trusted before,
 * or one git registered for the repository. A folder with a planted `.git` file (`gitdir: /some/other/repo/.git`)
 * resolves to the other repository's key but is neither, so it can't borrow that repository's trust.
 */
function rootBelongs(rec: TrustRecord, root: string | undefined, cwd: string): boolean {
  return root === undefined || rec.roots.includes(root) || registeredWorktrees(cwd).includes(root);
}

/**
 * trusted.json: per project directory (see trustPlace), what the user trusted. `old` is set when the file is still in
 * the first format, one global list of settings.toml hashes: that isn't tied to a project, so it reads as nothing
 * trusted.
 */
function readTrust(): { projects: Record<string, TrustRecord>; old: boolean } {
  const raw = readJson<unknown>(TRUST_PATH(), undefined);
  if (Array.isArray(raw)) return { projects: {}, old: true };
  const projects = isRecord(raw) && raw.version === 2 && isRecord(raw.projects) ? raw.projects : {};
  const record = (v: unknown): TrustRecord =>
    isRecord(v)
      ? { hashes: strs(v.hashes), roots: strs(v.roots), servers: strs(v.servers), files: fileHashes(v.files) }
      : { hashes: strs(v), roots: [], servers: [], files: {} };
  return { projects: Object.fromEntries(Object.entries(projects).map(([k, v]) => [k, record(v)])), old: false };
}

/** The per-file hashes of a trust record, keeping only well-formed entries. */
function fileHashes(v: unknown): Record<string, string> {
  if (!isRecord(v)) return {};
  return Object.fromEntries(Object.entries(v).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/**
 * The trust files that aren't as the last /trust covered them, by path: added, changed or removed since. A command file
 * that is no trust file any more, because the user's command or skill of its name is gone, counts as it is on disk.
 */
function notCovered(cwd: string, files: TrustFile[], before: TrustRecord['files']): string[] {
  const now = new Map(files.map((f) => [f.path, f]));
  const hashNow = (path: string) => {
    const file = now.get(path) ?? (path.startsWith(`${PROJECT_COMMANDS_DIR}/`) ? trustFile(cwd, path) : undefined);
    return file && hash(file.text);
  };
  return [...new Set([...Object.keys(before), ...now.keys()])].sort().filter((p) => before[p] !== hashNow(p));
}

const NO_NAMES: OwnNames = { commands: new Set(), skills: new Set() };

/**
 * The trust files added, changed or removed since this project directory was last trusted, by path; none when it
 * was never trusted here or the record predates per-file hashes. A command file that needs trust only for its name is
 * not said to be new: it may have been there all along, and the user's command or skill of that name came later.
 */
function changedSinceTrust(cwd: string, files: TrustFile[]): string[] {
  const before = recordHere(cwd)?.files ?? {};
  if (!Object.keys(before).length) return [];
  const onlyNamed = (path: string) => {
    const file = files.find((f) => f.path === path && path.startsWith(`${PROJECT_COMMANDS_DIR}/`));
    return file !== undefined && !Object.values(commandNeeds(file, NO_NAMES)).some(Boolean);
  };
  return notCovered(cwd, files, before).filter((path) => before[path] !== undefined || !onlyNamed(path));
}

/** The trust files changed since this project was last trusted (see changedSinceTrust), for `quail doctor`. */
export function trustChanges(cwd: string): string[] {
  return changedSinceTrust(cwd, trustFiles(cwd));
}

function writeTrust(projects: Record<string, TrustRecord>) {
  writeJson(TRUST_PATH(), { version: 2, projects });
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** This project directory's trust record, when the user trusted it with exactly these files from this checkout. */
function trustedRecord(cwd: string, files: TrustFile[] = trustFiles(cwd)): TrustRecord | undefined {
  const rec = recordHere(cwd);
  if (!rec || !(rec.hashes.includes(trustHash(files)) || coveredAsItIs(cwd, files, rec))) return undefined;
  return rec;
}

/** A project instruction file: its text, or why it wasn't read. */
export type Instructions = { path: string; text: string } | { path: string; problem: string };

/** This project directory's trust record, whatever its files are now; none for a checkout it isn't for (rootBelongs). */
function recordHere(cwd: string): TrustRecord | undefined {
  const { key, root } = trustPlace(cwd);
  const rec = readTrust().projects[key];
  return rec && rootBelongs(rec, root, cwd) ? rec : undefined;
}

/** Whether the last /trust covered every one of `files` as it is, with at most more command files (see notCovered). */
const coveredAsItIs = (cwd: string, files: TrustFile[], { files: before }: TrustRecord): boolean =>
  Object.keys(before).length > 0 && !notCovered(cwd, files, before).length;

/**
 * The project instruction files to put in the prompt, by path: only once the project is trusted with them as they are,
 * and as the text that trust was checked against (never a second read that could differ). One that couldn't be read
 * comes with the reason, so its rules are never missing without a word (#517).
 */
export function trustedInstructions(cwd: string): Instructions[] {
  const files = trustFiles(cwd);
  if (!isProjectTrusted(cwd, files)) return [];
  return files
    .filter((f) => PROJECT_INSTRUCTION_FILES.includes(f.path))
    .map(({ path, text, problem }) => (problem ? { path, problem } : { path, text }));
}

/**
 * The project's agent files (`.quail/agents/*.md`) to load, by path: none until the project is trusted with them as
 * they are, and the text that trust was checked against.
 */
export function trustedAgentFiles(cwd: string): { path: string; text: string }[] {
  const files = trustFiles(cwd);
  if (!isProjectTrusted(cwd, files)) return [];
  return files.filter((f) => f.path.startsWith(`${PROJECT_AGENTS_DIR}/`) && !f.problem);
}

/** Whether the user trusted this project directory with exactly these files (default: as they are on disk now). */
export function isProjectTrusted(cwd: string, files: TrustFile[] = trustFiles(cwd)): boolean {
  return trustedRecord(cwd, files) !== undefined;
}

/**
 * What a binary is, for trust: its real path and its content (or size and mtime when it is big). A `git pull` or an
 * install that replaces node_modules/.bin/typescript-language-server changes it, so the new binary needs /trust.
 */
function serverFingerprint(bin: string): string | undefined {
  try {
    const real = realpathSync(bin);
    const st = statSync(real);
    if (!st.isFile()) return undefined;
    const body = st.size <= HASH_LIMIT ? hash(readFileSync(real, 'latin1')) : `${st.size}:${st.mtimeMs}`;
    return hash(`${real}\0${body}`);
  } catch {
    return undefined;
  }
}

/** Whether a language server binary from the project may run: the project is trusted, with this binary as it is now. */
export function isServerTrusted(cwd: string, bin: string): boolean {
  const fp = serverFingerprint(bin);
  return fp !== undefined && (trustedRecord(cwd)?.servers.includes(fp) ?? false);
}

/**
 * Trust this project directory as it is now (/trust, `quail trust`): its settings.toml, the shell and the models in
 * its commands, and its own language servers, from this checkout. Returns the files the trust covers.
 */
export function trustProject(cwd: string): string[] {
  const files = trustFiles(cwd);
  const { projects } = readTrust();
  const { key, root } = trustPlace(cwd);
  const rec = projects[key] ?? { hashes: [], roots: [], servers: [], files: {} };
  const h = trustHash(files);
  const add = (list: string[], items: string[], max: number) =>
    [...list.filter((x) => !items.includes(x)), ...items].slice(-max);
  const servers = allProjectServerBinaries(cwd)
    .map(serverFingerprint)
    .filter((f): f is string => f !== undefined);
  projects[key] = {
    hashes: add(rec.hashes, [h], MAX_TRUSTED),
    roots: add(rec.roots, root ? [root] : [], MAX_TRUSTED),
    servers: add(rec.servers, servers, MAX_SERVERS),
    files: Object.fromEntries(files.map((f) => [f.path, hash(f.text)])),
  };
  writeTrust(projects);
  return files.map((f) => f.path);
}

const SETTINGS_NEED = '.quail/settings.toml has hooks, checks or allow rules';

/** Said wherever trusting a settings.toml is offered or done: trust covers the commands as written, not their scripts. */
const SCRIPTS_CAVEAT =
  "Trusting runs these hooks and checks as written; the scripts they call aren't checked again when they change.";

const listed = (cwd: string, paths: string[]) => paths.map((p) => inOneLine(relative(cwd, p) || p)).join(', ');

/**
 * Trusted files as a reader wants them: one entry per skill folder (`skill name (N files)`), other files by path. Each
 * on one line, what can't be seen in it written out: the project chose the names.
 */
function trustedNames(files: string[]): string[] {
  const skills = new Map<string, number>();
  const names: string[] = [];
  for (const f of files) {
    const dir = PROJECT_SKILL_DIRS.find((d) => f.startsWith(`${d}/`));
    const skill = dir && f.slice(dir.length + 1).split('/')[0];
    if (!skill) {
      names.push(f);
      continue;
    }
    if (!skills.has(skill)) names.push(`\0${skill}`);
    skills.set(skill, (skills.get(skill) ?? 0) + 1);
  }
  return names.map((n) => {
    if (!n.startsWith('\0')) return inOneLine(n);
    const count = skills.get(n.slice(1)) ?? 1;
    return `skill ${inOneLine(n.slice(1))}${count > 1 ? ` (${count} files)` : ''}`;
  });
}

/**
 * What /trust and `quail trust` say they turned on, given the files trustProject returned. `beforeSession` is the
 * start-up picker: the session isn't built yet, so instructions and agents load now and there is nothing to restart.
 * `config` has the MCP servers whose tools the project's rules and hooks can name.
 */
export function trustedSummary(
  files: string[],
  cwd: string,
  o: { beforeSession?: boolean; config?: Config } = {},
): string {
  const servers = allProjectServerBinaries(cwd);
  const parts: string[] = [];
  const settings = files.includes(SETTINGS_FILE) ? trustFile(cwd, SETTINGS_FILE) : undefined;
  const { unreadable, mistakes } = settings ? readProjectSettings(cwd, settings, o.config, true) : {};
  // Trusting a file quail can't read turns nothing on.
  const on = unreadable ? files.filter((f) => f !== SETTINGS_FILE) : files;
  if (on.length)
    parts.push(
      `Trusted ${trustedNames(on).join(', ')} as they are now: hooks, checks, allow rules, project skills, and the shell and models of project commands are on until one of them changes.`,
    );
  // The system prompt is frozen for the cache and agents load with the session, so these wait for a new one.
  if (
    !o.beforeSession &&
    files.some((f) => PROJECT_INSTRUCTION_FILES.includes(f) || f.startsWith(`${PROJECT_AGENTS_DIR}/`))
  )
    parts.push('Project instructions and agents take effect in a new session (restart quail).');
  if (unreadable) parts.push(unreadable);
  else if (settings) parts.push(SCRIPTS_CAVEAT);
  // The session that follows the start-up picker says it among its own notices.
  if (mistakes && !o.beforeSession) parts.push(mistakes);
  if (servers.length)
    parts.push(`quail can start the project's own language servers (${listed(cwd, servers)}) until they change.`);
  if (!parts.length)
    return 'Trusted this project. It has no .quail/settings.toml, project commands that run shell or name a model, skills or language servers of its own yet.';
  return parts.join(' ');
}

/** Whether a project settings file has parts that run commands or loosen permissions. */
function wantsTrust(proj: Record<string, unknown>): boolean {
  const perms = (proj.permissions ?? {}) as Record<string, unknown>;
  const checks = (proj.checks ?? {}) as Partial<Checks>;
  return (
    strs(perms.allow).length > 0 ||
    (Array.isArray(proj.hooks) && proj.hooks.length > 0) ||
    !!checks.afterEdit ||
    !!checks.verify
  );
}

function savedRules(key: string): string[] {
  return readJson<Record<string, string[]>>(SAVED_RULES_PATH(), {})[key] ?? [];
}

export function saveRule(key: string, rule: string) {
  const all = readJson<Record<string, string[]>>(SAVED_RULES_PATH(), {});
  const list = all[key] ?? [];
  if (!list.includes(rule)) all[key] = [...list, rule];
  writeJson(SAVED_RULES_PATH(), all);
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** A project's settings.toml as read: parsed, or why it can't be. The sentences are those of Settings. */
type ProjectFile =
  | { parsed: Record<string, unknown>; mistakes?: string; unreadable?: undefined }
  | { unreadable: string; mistakes?: undefined };

/**
 * Reads the project's settings.toml. What it says of a mistake leads with the rules, as losing those is what can do
 * harm: in auto mode a command the project denies runs unasked. `config` has the MCP servers a rule or hook can name a
 * tool of, and only a file you `trusted` has the patterns of its hooks tried.
 */
function readProjectSettings(cwd: string, file: TrustFile, config: Config | undefined, trusted: boolean): ProjectFile {
  const unreadable = (why: string) => ({
    unreadable: `quail can't read ${projectSettingsPath(cwd)}, so this project's deny and ask rules don't apply until you fix it: ${why}`,
  });
  if (file.problem) return unreadable(`${file.problem}. Make it a regular file of at most 256 KB that you can read.`);
  try {
    const parsed = parse(file.text) as Record<string, unknown>;
    // Rules first: checkRules also takes a rule list out of a table it was put in by mistake.
    const { text } = file;
    const lineOf = lineFinder(text);
    const tools = knownTools(config);
    const issues = [
      ...checkRules(parsed, text, lineOf, tools),
      ...checkCommands(parsed, text, lineOf, { tools, trusted }),
    ].slice(0, MAX_REPORTED);
    return { parsed, mistakes: issues.length ? issuesIn(projectSettingsPath(cwd), issues) : undefined };
  } catch (e) {
    const why = explainTomlError((e as Error).message).replace(/\n+/g, '. ');
    return unreadable(why.endsWith('.') ? why : `${why}.`);
  }
}

/** `In <file>, permissions.deny should be a list (line 2), so it doesn't apply. …`: the issues as one notice. */
const issuesIn = (file: string, issues: ConfigIssue[]) =>
  `In ${file}, ${issues.map((i) => `${i.path} ${i.message}${/[.?!]$/.test(i.message) ? '' : '.'}`).join(' ')}`;

/** The notice about the project's settings file that every surface shows unasked: something in it doesn't apply. */
export const projectProblem = (s: Settings): string | undefined => s.unreadable ?? s.mistakes;

/** What of this run's permissions doesn't apply: the project's settings file, then the rules given with --allow. */
export const runProblems = (s: { config: Config; settings: Settings; cliRules?: Partial<Rules> }): string[] =>
  [
    projectProblem(s.settings),
    flagProblem('--allow', s.cliRules?.allow, s.config),
    deniedAnyway(s.cliRules?.allow, s.cliRules?.deny),
  ].filter((text) => text !== undefined);

/**
 * runProblems, after the rules, hooks and checks of your own config.toml that don't apply. For /permissions, for a
 * client of quail serve and for a page, which has no other place that says a word about config.toml's.
 */
export function settingsProblems(s: { config: Config; settings: Settings; cliRules?: Partial<Rules> }): string[] {
  const own = currentIssues(s.config).filter((i) => i.rule || isAboutCommands(i));
  return [
    ...(own.length ? [`${issuesIn(tildify(configPath()), own)} Fix it, then restart quail.`] : []),
    ...runProblems(s),
  ];
}

/**
 * `held`, the settings of a running conversation, with the deny and ask rules `next` adds: the same project's file,
 * read again because of `held.mistakes`. Nothing goes away. An edit of a file without mistakes changes no running
 * conversation either, so what this one denies, asks about or runs as a hook stays.
 */
export function withAddedRules(held: Settings, next: Settings): Settings {
  const both = (list: 'deny' | 'ask') => [...new Set([...held.rules[list], ...next.rules[list]])];
  return {
    ...held,
    rules: { allow: held.rules.allow, deny: both('deny'), ask: both('ask') },
    mistakes: projectProblem(next),
  };
}

/**
 * What to say once the project's file is read again without a mistake: `next` is the file, `applied` what the
 * conversation now has. Hooks, checks and allow rules only ever come with /trust, so a change to them is still to come.
 */
export function readAgain(applied: Settings, next: Settings): string {
  const waits =
    next.trustNeeds?.needs.includes(SETTINGS_NEED) ||
    !isDeepStrictEqual([applied.hooks, applied.checks], [next.hooks, next.checks]);
  const said = "quail has read this project's settings again: its deny and ask rules apply now.";
  return waits ? `${said} Changes to its hooks, checks and allow rules take effect with /trust.` : said;
}

/**
 * What to say once the project's file, which had a mistake, is gone: deleted, or not on another git branch. `kept` when
 * the conversation has the parts of it that applied.
 */
export function fileGone(kept: boolean): string {
  const now = kept ? 'What this conversation already has from it still applies' : 'No rules come from it now';
  return `This project's settings file is gone. ${now}, and quail looks for it again at each message.`;
}

/** `extra` is what this run was given with --allow and --deny. A rule there that is none is left out (flagProblem). */
export function loadSettings(config: Config, cwd: string, extra: Partial<Rules> = {}): Settings {
  const key = projectKey(cwd);
  const rules: Rules = {
    allow: [...config.permissions.allow, ...savedRules(key), ...(extra.allow ?? []).filter((r) => parseRule(r))],
    deny: [...config.permissions.deny, ...(extra.deny ?? [])],
    ask: [...config.permissions.ask, ...(extra.ask ?? [])],
  };
  const hooks = [...config.hooks];
  const checks = { ...config.checks };
  // Settings and commands are read once, here: what is trusted is exactly what applies.
  const files = trustFiles(cwd);
  const trusted = isProjectTrusted(cwd, files);
  const out: Settings = { rules, hooks, checks, key, trusted };
  const needsTrust = trustNeeds(cwd, files, trusted);
  const untrusted = () => {
    if (!needsTrust.length) return out;
    const changed = trusted ? [] : changedSinceTrust(cwd, files);
    const needs = changed.length
      ? [...needsTrust, `${changed.join(', ')} changed since you last trusted this project`]
      : needsTrust;
    // Names from a project that isn't trusted yet: none may start a line that reads as quail's own.
    const shown = needs.map(inOneLine);
    const again = trusted || recordHere(cwd) !== undefined;
    const caveat = needs.includes(SETTINGS_NEED) ? SCRIPTS_CAVEAT : undefined;
    const note = oldTrustNote();
    out.untrusted = untrustedNotice(shown, again, caveat, note);
    out.trustNeeds = { needs: shown, again, caveat, note };
    return out;
  };

  const settings = files.find((f) => f.path === SETTINGS_FILE);
  if (settings === undefined) return untrusted();
  out.projectFile = projectSettingsPath(cwd);
  const read = readProjectSettings(cwd, settings, config, trusted);
  // Fails closed: nothing of the file is used, so it allows and runs nothing.
  if (read.unreadable !== undefined) {
    out.unreadable = read.unreadable;
    return out;
  }
  out.mistakes = read.mistakes;
  const proj = read.parsed;
  const perms = (proj.permissions ?? {}) as Record<string, unknown>;
  rules.deny.push(...strs(perms.deny));
  rules.ask.push(...strs(perms.ask));

  const projChecks = (proj.checks ?? {}) as Partial<Checks>;
  const projHooks = (Array.isArray(proj.hooks) ? proj.hooks : []) as Hook[];
  if (!wantsTrust(proj)) return untrusted();
  if (!trusted) {
    needsTrust.unshift(SETTINGS_NEED);
    return untrusted();
  }
  rules.allow.push(...strs(perms.allow));
  hooks.push(...projHooks.filter((h) => h && typeof h.command === 'string' && typeof h.event === 'string'));
  if (typeof projChecks.afterEdit === 'string') checks.afterEdit = projChecks.afterEdit;
  if (typeof projChecks.verify === 'string') checks.verify = projChecks.verify;
  if (typeof projChecks.maxRounds === 'number') checks.maxRounds = projChecks.maxRounds;
  return untrusted();
}

/**
 * The settings of a run nobody watches (a schedule's): the owner's own config.toml, and of the folder it runs in only
 * what makes quail more careful, its deny and ask rules. What the folder allows, the hooks and checks it runs and the
 * rules saved for it were agreed to by someone working there.
 */
export function unattendedSettings(config: Config, cwd: string): Settings {
  const { rules, key, projectFile, unreadable, mistakes } = loadSettings(config, cwd);
  return {
    rules: { ...rules, allow: [...config.permissions.allow] },
    hooks: [...config.hooks],
    checks: { ...config.checks },
    trusted: false,
    ...{ key, projectFile, unreadable, mistakes },
  };
}

/**
 * What in the project waits for /trust, apart from settings.toml (loadSettings adds that once it has parsed it):
 * command files (see commandNeeds), project skills, and the project's own language servers, which also wait when they
 * are new or changed since the last /trust.
 */
function trustNeeds(cwd: string, files: TrustFile[], trusted: boolean): string[] {
  const needs: string[] = [];
  const instructions = files.filter((f) => PROJECT_INSTRUCTION_FILES.includes(f.path)).map((f) => f.path);
  if (instructions.length && !trusted) needs.push(`project instructions ${instructions.join(', ')}`);
  const agents = files.filter((f) => f.path.startsWith(`${PROJECT_AGENTS_DIR}/`)).map((f) => basename(f.path, '.md'));
  if (agents.length && !trusted)
    needs.push(
      `${agents.length === 1 ? 'project agent' : 'project agents'} ${agents.join(', ')} in ${PROJECT_AGENTS_DIR}/`,
    );
  if (!trusted) needs.push(...commandsNeeding(files));
  for (const dir of trusted ? [] : PROJECT_SKILL_DIRS) {
    const skills = files.filter((f) => projectSkillDir(f.path) === dir).map((f) => f.path.split('/')[2]);
    if (skills.length)
      needs.push(`${skills.length === 1 ? 'project skill' : 'project skills'} ${skills.join(', ')} in ${dir}/`);
  }
  const servers = allProjectServerBinaries(cwd).filter((b) => !isServerTrusted(cwd, b));
  if (servers.length) {
    const one = servers.length === 1;
    needs.push(
      trusted
        ? `${listed(cwd, servers)} ${one ? 'is a language server' : 'are language servers'} from the project, new or changed since you trusted it`
        : `${listed(cwd, servers)} ${one ? 'is a language server' : 'are language servers'} from the project`,
    );
  }
  return needs;
}

/** What the project's command files need trust for, one entry per reason with the files it holds for. */
function commandsNeeding(files: TrustFile[]): string[] {
  const commands = files.filter((f) => f.path.startsWith(`${PROJECT_COMMANDS_DIR}/`));
  if (!commands.length) return [];
  const own = ownNames();
  const entry = (need: keyof ReturnType<typeof commandNeeds>, one: string, many: string) => {
    const paths = commands.filter((f) => commandNeeds(f, own)[need]).map((f) => f.path);
    return paths.length ? [`${paths.join(', ')} ${paths.length === 1 ? one : many}`] : [];
  };
  return [
    ...entry('shell', 'runs shell commands', 'run shell commands'),
    ...entry('model', 'names the model it runs on', 'name the model they run on'),
    ...entry('replaces', 'replaces a command of yours', 'replace commands of yours'),
    ...entry('hides', 'takes the name of a skill of yours', 'take the names of skills of yours'),
  ];
}

/**
 * The first time trust needs are reported after trusted.json was in the old global format: why earlier trust no
 * longer counts. The file is rewritten so the line shows once.
 */
function oldTrustNote(): string | undefined {
  if (!readTrust().old) return undefined;
  try {
    writeTrust({});
  } catch {}
  return 'quail now ties trust to each project; trust it again with /trust.';
}

/** The startup notice for what waits for /trust. */
function untrustedNotice(needs: string[], again: boolean, caveat?: string, note?: string): string {
  const how = surface() === 'terminal' ? '/trust, or `quail trust` in a shell' : 'type /trust here';
  let text = `${needs.join('; and ')}. They stay off until you trust this project${again ? ' again' : ''}: ${how}.`;
  if (caveat) text += ` ${caveat}`;
  if (note) text += ` ${note}`;
  return text;
}

// ── permission rules ────────────────────────────────────────────────────────

/** A name below a folder, to ask whether a rule covers the folder's whole contents (`secrets/**` covers `secrets`). */
const PROBE = 'quail-probe';

/** Where a path argument leads: as written (`..` collapsed, `~` expanded) and once symlinks are followed. */
interface PathTarget {
  lexical: string;
  /** Undefined when it can't be worked out (a symlink loop, a folder quail can't read). */
  real?: string;
  folder: boolean;
}

/**
 * How a tool reads its `path` is its ToolTraits.pathIs, looked up by name (a name quail doesn't define gets
 * UNKNOWN_TRAITS). A folder tool reads a whole folder, so a rule covering everything below that folder covers it.
 * Without a path, a folder tool reads `.`; so does code_nav, since it then looks the symbol up across the whole
 * project. A tool quail can't see into has its path judged as a folder, and none means no target.
 */
function pathTarget(tool: string, args: Record<string, unknown>, cwd: string): PathTarget | undefined {
  const given = typeof args.path === 'string';
  const { pathIs } = traitsByName(tool);
  const project = pathIs === 'folder' || pathIs === 'file-or-project';
  const folder = pathIs === 'folder' || pathIs === 'file-or-folder' || (pathIs === 'file-or-project' && !given);
  const p = given ? (args.path as string) : project ? '.' : undefined;
  if (p === undefined) return undefined;
  const lexical = resolvePath(cwd, p);
  return { lexical, real: realTarget(lexical), folder };
}

/** What a rule's pattern is matched against for each tool. A path is where it really leads, relative to the project. */
function ruleSubject(tool: string, args: Record<string, unknown>, cwd: string): string | undefined {
  const t = typeof args.path === 'string' ? pathTarget(tool, args, cwd) : undefined;
  if (t) return (t.real ? relative(realRoot(cwd), t.real) : relative(cwd, t.lexical)) || '.';
  if (tool === 'run_command') return String(args.command ?? '');
  if (tool === 'fetch_url') return String(args.url ?? '');
  if (tool === 'web_search') return String(args.query ?? '');
  if (tool === 'task') return String(args.agent ?? 'explore');
  return undefined;
}

function globToRegex(glob: string, paths: boolean, flags = ''): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:/)?';
        }
      } else re += paths ? '[^/]*' : '.*';
    } else if (ch === '?') re += paths ? '[^/]' : '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // `s`: `**` also spans a newline in a file name, so `secrets/**` covers `secrets/a\nb`.
  return new RegExp(`^${re}$`, `s${flags}`);
}

/**
 * The form a fetch_url subject is matched in: scheme, host, port, path and query, with no user info or fragment, so a
 * pattern sees where the request really goes. Undefined for anything that isn't an http or https URL.
 */
function normalizedUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
  return `${u.protocol}//${u.host}${u.pathname}${u.search}`;
}

/**
 * Whether one rule covers a call's subject. A fetch_url pattern is matched on the normalised URL with paths on, so
 * a host glob like `https://*.example.com/` can't reach another host through a path, query or fragment, and one `*`
 * stays in one segment (`**` spans them). Deny and ask rules (`careful`) also keep their old, looser reading, where
 * `*` spans anything, so a broad rule like `fetch_url(*evil.com*)` still catches every URL it caught before; and a
 * URL that doesn't parse meets them but never an allow rule.
 */
function matchOne(rule: string, tool: string, subject: string | undefined, careful = false): boolean {
  const r = parseRule(rule);
  if (!r) return false;
  if (r.tool !== '*' && r.tool !== tool) return false;
  if (!r.pattern || coversEveryCall(r.pattern)) return true;
  if (subject === undefined) return false;
  if (tool === 'run_command') return commandGlob(r.pattern).test(subject);
  if (tool === 'fetch_url') {
    const url = normalizedUrl(subject);
    if (url === undefined) return careful;
    if (globToRegex(r.pattern, true).test(url)) return true;
    return careful && (globToRegex(r.pattern, false).test(url) || globToRegex(r.pattern, false).test(subject));
  }
  return globToRegex(r.pattern, tool !== 'web_search').test(subject);
}

/**
 * The patterns a path rule stands for: `~` expanded, a leading `./` dropped, and for an absolute one also the same
 * pattern under its fixed folder's real path (a rule on `/var/x/**` covers `/private/var/x` on macOS).
 */
function pathPatterns(pattern: string): string[] {
  let p = pattern === '~' || pattern.startsWith('~/') ? join(homedir(), pattern.slice(1)) : pattern;
  while (p.startsWith('./')) p = p.slice(2);
  if (!isAbsolute(p)) return [p];
  const parts = p.split('/');
  const firstGlob = parts.findIndex((s) => /[*?]/.test(s));
  const fixed = firstGlob < 0 ? p : parts.slice(0, firstGlob).join('/') || '/';
  const real = realTarget(fixed);
  if (!real || real === fixed) return [p];
  return [p, firstGlob < 0 ? real : `${real.replace(/\/$/, '')}/${parts.slice(firstGlob).join('/')}`];
}

/**
 * Whether a path rule's pattern covers a target. A relative pattern is matched against the path relative to the
 * project root, an absolute or `~` one against the absolute path. An allow rule (`careful` false) looks only at the
 * real path, so a symlink can't carry it out of the folder it names. Deny and ask rules (`careful`) also look at the
 * path as written, ignore case (macOS disks usually do), cover a folder tool when they cover everything below its
 * folder, and fail closed: when the real path can't be worked out, every one of them applies.
 */
function pathMatches(pattern: string, t: PathTarget, cwd: string, careful: boolean): boolean {
  if (t.real === undefined) return careful;
  const forms = [{ abs: t.real, root: realRoot(cwd) }];
  if (careful) forms.push({ abs: t.lexical, root: resolve(cwd) });
  const candidates = forms.flatMap(({ abs, root }) => {
    const paths = careful && t.folder ? [abs, join(abs, PROBE)] : [abs];
    return paths.map((p) => ({ abs: p, rel: relative(root, p) || '.' }));
  });
  return pathPatterns(pattern).some((p) => {
    const re = globToRegex(p, true, careful ? 'i' : '');
    return candidates.some((c) => re.test(isAbsolute(p) ? c.abs : c.rel));
  });
}

/**
 * Whether a rule names this tool: itself, `*`, or (deny and ask rules) read_file, for any tool that reads files
 * (ToolTraits.underReadRules), so a grep can't read what they block.
 */
const namesTool = (ruleTool: string, tool: string, careful: boolean) =>
  ruleTool === '*' || ruleTool === tool || (careful && ruleTool === 'read_file' && traitsByName(tool).underReadRules);

/** matchOne for a call with a path argument, matched on where the path really leads (see pathMatches). */
function matchPath(rule: string, tool: string, t: PathTarget, cwd: string, careful: boolean): boolean {
  const r = parseRule(rule);
  if (!r || !namesTool(r.tool, tool, careful)) return false;
  if (!r.pattern || coversEveryCall(r.pattern)) return true;
  return pathMatches(r.pattern, t, cwd, careful);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A run_command pattern: `*` matches anything (newlines too), `?` one character, and `\` makes the next `*`,
 * `?` or `\` literal, so an exact rule can hold those characters (see escapeGlob).
 */
function commandGlob(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const next = glob[i + 1];
    if (ch === '\\' && (next === '*' || next === '?' || next === '\\')) re += escapeRegExp(glob[++i]);
    else if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += escapeRegExp(ch);
  }
  return new RegExp(`^${re}$`, 's');
}

const escapeGlob = (s: string) => s.replace(/[\\*?]/g, '\\$&');

export type Decision = 'allow' | 'deny' | 'ask' | undefined;

export function decide(rules: Rules, tool: string, args: Record<string, unknown>, cwd: string): Decision {
  if (tool === 'run_command') return decideCommand(rules, ruleSubject(tool, args, cwd) ?? '');
  const target = pathTarget(tool, args, cwd);
  const subject = target ? undefined : ruleSubject(tool, args, cwd);
  const any = (list: string[], careful: boolean) =>
    list.some((r) => (target ? matchPath(r, tool, target, cwd, careful) : matchOne(r, tool, subject, careful)));
  if (any(rules.deny, true)) return 'deny';
  if (any(rules.ask, true)) return 'ask';
  if (any(rules.allow, false)) return 'allow';
  return undefined;
}

/** The first deny rule that covers a call, as it is written in the settings; undefined when none does. */
export function denyRuleFor(
  rules: Rules,
  tool: string,
  args: Record<string, unknown>,
  cwd: string,
): string | undefined {
  return rules.deny.find((rule) => decide({ allow: [], ask: [], deny: [rule] }, tool, args, cwd) === 'deny');
}

/**
 * Whether deny or ask rules keep a file out of a search: grep and list_dir leave such files out of what they show
 * (read_file on one then asks or is refused), so searching a folder above them can't read past the rules.
 */
export function readBlocked(rules: Rules, tool: string, abs: string, cwd: string, approved?: string): boolean {
  const t: PathTarget = { lexical: abs, real: realTarget(abs), folder: false };
  const covers = (r: string) => matchPath(r, tool, t, cwd, true);
  if (rules.deny.some(covers)) return true;
  // The user approved this call's own path after an ask: ask rules no longer hide what is inside it.
  const realApproved = approved === undefined ? undefined : realTarget(approved);
  if (realApproved && t.real && within(realApproved, t.real)) return false;
  return rules.ask.some(covers);
}

/** find's options that run another program or delete files. */
const FIND_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete']);

/**
 * Deny and ask rules match the whole line or any command in it: nested ones (`$(…)`, `sh -c`, groups) and
 * unwrapped ones (`sudo FOO=1 /bin/rm x` is also `rm x`), so a deny rule `X*` catches X however it's hidden.
 * An allow rule has to cover every statement, and never covers a line the reader can't see through. When the
 * program is a variable, any deny or ask rule makes the line ask.
 */
function decideCommand(rules: Rules, command: string): Decision {
  const line = parseShellLine(command);
  const matchesLine = (rule: string) => line.texts.some((text) => matchOne(rule, 'run_command', text));
  if (rules.deny.some(matchesLine)) return 'deny';
  // `c=rm; $c x`: the program is a variable, so no deny or ask rule can be ruled out. The same when the reader gave up.
  const forRunCommand = (rule: string) => ['run_command', '*'].includes(parseRule(rule)?.tool ?? '');
  const programUnknown =
    line.tooDeep || line.commands.some((c) => c.unresolved && /[$`]/.test(c.argv[0]) && !setsVariableFirst(c.argv));
  if (programUnknown && [...rules.deny, ...rules.ask].some(forRunCommand)) return 'ask';
  if (rules.ask.some(matchesLine)) return 'ask';
  // find's -exec family runs any program and -delete deletes, so `find*` (meant as "let it look for files") doesn't
  // cover them: only a rule whose pattern names the option itself, or a bare `run_command` rule, does.
  const findActions = line.commands.flatMap((c) =>
    c.argv[0] === 'find' ? c.argv.filter((a) => FIND_ACTIONS.has(a)) : [],
  );
  const coversFind = (rule: string) => {
    const pattern = parseRule(rule)?.pattern;
    return pattern === undefined || findActions.every((a) => pattern.includes(a));
  };
  const allowed = (raw: string) => rules.allow.some((rule) => matchOne(rule, 'run_command', raw) && coversFind(rule));
  if (!line.opaque && line.statements.length > 0 && line.statements.every((s) => allowed(s.raw))) return 'allow';
  return undefined;
}

/**
 * Tools whose second word is a subcommand, so "always allow" can offer `tool sub*` (`npm test*`). Each lists
 * the subcommands that run whatever program or file comes next (`npm exec`, `uv run`): those get an exact rule.
 */
const SUBCOMMAND_TOOLS = new Map<string, string[]>([
  ['npm', ['exec', 'x']],
  ['pnpm', ['exec', 'dlx']],
  ['yarn', ['exec', 'dlx']],
  ['bun', ['run', 'x']],
  ['deno', ['run', 'eval', 'x']],
  ['cargo', []],
  ['go', ['run']],
  ['git', []],
  ['make', []],
  ['uv', ['run', 'tool']],
  ['poetry', ['run']],
  ['swift', ['run']],
  ['dotnet', ['run', 'exec']],
]);

/**
 * The rule "always allow … in this project" offers for a command: `tool sub*` for a subcommand of a known
 * tool, otherwise the exact command. Never a bare `prog*`, which would allow all of `rm*` or `node*`.
 */
function suggestCommandRule(command: string): string | undefined {
  const line = parseShellLine(command);
  if (line.opaque || line.statements.length !== 1) return undefined;
  const [{ argv, raw }] = line.statements;
  const [program, sub] = argv;
  const runners = SUBCOMMAND_TOOLS.get(program);
  const subcommand =
    runners !== undefined &&
    sub !== undefined &&
    /^[a-z][a-z0-9-]*$/.test(sub) &&
    !runners.includes(sub) &&
    raw.startsWith(`${program} ${sub}`);
  return subcommand ? `run_command(${program} ${sub}*)` : `run_command(${escapeGlob(raw)})`;
}

/**
 * A sensible rule to offer for "always allow this in the project", or undefined to offer none. `traits` are the
 * calling tool's own (an MCP tool's are a copy of UNKNOWN_TRAITS, so it keeps its bare-name rule); by default the
 * built-in's of that name.
 */
export function suggestRule(
  tool: string,
  args: Record<string, unknown>,
  cwd: string,
  traits: ToolTraits = traitsByName(tool),
): string | undefined {
  const subject = ruleSubject(tool, args, cwd);
  if (tool === 'run_command') return suggestCommandRule(subject ?? '');
  // A tool quail knows nothing about (no traits declared, or a built-in whose module isn't loaded) gets no rule: the
  // bare name would allow every call of it, which for edit_file means every file (fails closed).
  const named = traitsByName(tool);
  if (traits === UNKNOWN_TRAITS) return undefined;
  // A rule names a tool, not a tool object: if the built-in of this name writes files (an MCP tool can share the name),
  // the rule must be scoped to a folder, and a call without a path gets none.
  if (traits.writesPath || named.writesPath) {
    if (!subject || subject.startsWith('..')) return undefined;
    const dir = dirname(subject);
    return `${tool}(${dir === '.' ? '**' : `${dir}/**`})`;
  }
  if (tool === 'fetch_url' && subject) {
    // `/**`, not `/*`: "always allow this site" covers every page on it, while the host stays fixed.
    try {
      return `fetch_url(${new URL(subject).origin}/**)`;
    } catch {
      return undefined;
    }
  }
  return tool;
}

// ── hooks and checks ────────────────────────────────────────────────────────

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The signal that ended the command, when one did (its code is then 1, or 124 after a timeout). */
  signal?: string;
  /** The shell itself couldn't be started (code 127; stderr says why). */
  startFailed?: boolean;
}

/**
 * Run a hook or check command (sandboxed in auto mode) with `input` on stdin, collecting the last 400 kB of each
 * stream. A timeout exits 124 and a spawn failure 127, as in coreutils `timeout` and the shell.
 */
export function runShell(
  command: string,
  o: {
    cwd: string;
    input?: string;
    env?: Record<string, string>;
    timeoutSec?: number;
    signal?: AbortSignal;
    sandbox?: boolean;
    /** With sandbox: no network either (see sandboxProfile). */
    offline?: Offline;
    onOutput?: (chunk: string) => void;
  },
): Promise<ShellResult> {
  return new Promise((resolve) => {
    // A hook or check that traps SIGTERM is SIGKILLed after the grace period, so a stop or timeout always ends it.
    const run = spawnSandboxed(command, {
      cwd: o.cwd,
      sandbox: o.sandbox,
      offline: o.offline,
      env: { CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', PAGER: 'cat', ...o.env },
      signal: o.signal,
      timeoutMs: (o.timeoutSec ?? 60) * 1000,
      stdin: 'pipe',
    });
    const { child } = run;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: string) => {
      stdout = tailText(stdout + d, 400_000);
      o.onOutput?.(d);
    });
    child.stderr.on('data', (d: string) => {
      stderr = tailText(stderr + d, 400_000);
      o.onOutput?.(d);
    });
    child.on('error', (e) =>
      resolve({ code: 127, stdout, stderr: e.message, timedOut: run.timedOut, startFailed: true }),
    );
    run.onEnded((code, signal) => {
      // What a hook started in the background is its owner's, and runs on.
      run.group?.leave();
      resolve({
        code: run.timedOut ? 124 : (code ?? 1),
        stdout,
        stderr,
        timedOut: run.timedOut,
        ...(signal ? { signal } : {}),
      });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(o.input ?? '');
  });
}

export interface HookOutcome {
  /** Exit code 2: the hook blocks the action; this is its message (stderr). */
  block?: string;
  /** Exit code 0 stdout, added to the context. */
  context: string[];
  /** Other failures, shown to the user only. */
  warnings: string[];
}

export async function runHooks(
  hooks: Hook[],
  event: HookEvent,
  payload: {
    cwd: string;
    sessionId: string;
    tool?: string;
    args?: Record<string, unknown>;
    result?: string;
    isError?: boolean;
    prompt?: string;
    signal?: AbortSignal;
    /** Run each hook in the sandbox run_command uses (auto mode with the sandbox on). */
    sandbox?: boolean;
    /** Once the conversation is tainted: a sandboxed hook runs with the network off too (see src/agent/egress.ts). */
    offline?: Offline;
  },
): Promise<HookOutcome> {
  const out: HookOutcome = { context: [], warnings: [] };
  const { sandbox, notice } = sandboxIn(payload.cwd, payload.sandbox);
  if (notice) out.warnings.push(notice);
  const matching = hooks.filter((h) => h.event === event && hookMatches(h.match, payload.tool));
  for (const h of matching) {
    const args = payload.args ?? {};
    const env: Record<string, string> = {
      QUAIL_EVENT: event,
      QUAIL_PROJECT_DIR: payload.cwd,
      QUAIL_SESSION_ID: payload.sessionId,
    };
    if (payload.tool) env.QUAIL_TOOL = payload.tool;
    if (typeof args.path === 'string') env.QUAIL_FILE = resolvePath(payload.cwd, args.path);
    if (typeof args.command === 'string') env.QUAIL_COMMAND = args.command;
    const input = JSON.stringify({
      event,
      session_id: payload.sessionId,
      cwd: payload.cwd,
      tool: payload.tool,
      args: payload.args,
      result: payload.result?.slice(0, 20000),
      is_error: payload.isError,
      prompt: payload.prompt,
    });
    const timeoutSec = hookTimeout(h.timeout);
    const r = await runShell(h.command, {
      cwd: payload.cwd,
      input,
      env,
      timeoutSec,
      signal: payload.signal,
      sandbox,
      offline: sandbox ? payload.offline : undefined,
    });
    if (r.code === 0) {
      if (r.stdout.trim()) out.context.push(r.stdout.trim().slice(0, 8000));
    } else if (r.code === 2) {
      out.block = (r.stderr.trim() || r.stdout.trim() || `blocked by hook: ${h.command}`).slice(0, 8000);
      break;
    } else if (failsClosed(h, event) && payload.signal?.aborted) {
      // The user's own stop killed the hook: still don't run the call, but the hook isn't at fault.
      out.block = `the user stopped this call before the hook \`${h.command}\` finished, so it was not run.`;
      break;
    } else if (failsClosed(h, event)) {
      const how = hookFailure(r, timeoutSec);
      out.block = `the hook \`${h.command}\` failed (${how}) and is set to fail closed, so this call was not run. Don't retry it; tell the user the hook needs fixing.`;
      out.warnings.push(
        `Blocked ${payload.tool ?? 'the'} call: PreToolUse hook \`${h.command}\` ${how}, and it has failClosed = true. Fix the hook, or set failClosed = false to let calls run when it fails.${sandboxNote(r, sandbox)}`,
      );
      break;
    } else
      out.warnings.push(
        `hook \`${h.command}\` ${r.timedOut ? 'timed out' : `exited ${r.code}`}${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}${sandboxNote(r, sandbox)}`,
      );
  }
  return out;
}

/**
 * Whether a hook whose `match` is `match` applies to `tool`. `match` is a regex that must match the whole tool name.
 * An invalid regex applies to every tool rather than none: a failClosed guard then blocks, instead of quietly
 * guarding nothing (configcheck reports the bad pattern).
 */
export function hookMatches(match: string | undefined, tool: string | undefined): boolean {
  if (!match || !tool) return true;
  let re: RegExp;
  try {
    re = new RegExp(`^(?:${match})$`);
  } catch {
    return true;
  }
  return re.test(tool);
}

/**
 * Whether a failure of hook `h` blocks the call: only PreToolUse hooks can, and any failClosed value other than
 * `false` counts as on, so a mistyped value (`"true"`, `1`) never quietly leaves a security hook failing open.
 */
function failsClosed(h: Hook, event: HookEvent): boolean {
  return event === 'PreToolUse' && h.failClosed !== undefined && h.failClosed !== false;
}

/** How a hook failed, in words for the user and the model: "timed out after 60s", "exited with 1". */
function hookFailure(r: ShellResult, timeoutSec: number): string {
  const why = r.stderr.trim().split('\n')[0]?.slice(0, 200);
  if (r.timedOut) return `timed out after ${timeoutSec}s`;
  if (r.startFailed) return `couldn't start: ${why || 'the shell failed to launch'}`;
  if (r.signal) return `was killed by ${r.signal}`;
  // The shell's own codes: 127 is "command not found", 126 "found but can't be run" (permissions, not a program).
  if (r.code === 127 || r.code === 126) return `couldn't start (exit ${r.code}${why ? `: ${why}` : ''})`;
  return `exited with ${r.code}${why ? `: ${why}` : ''}`;
}

/**
 * Run a check command; returns undefined when it passes. With `offline` (set once the conversation is tainted, see
 * src/agent/egress.ts) a sandboxed check also runs with the network off, and a failure gets that note.
 */
export async function runCheck(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutSec = 300,
  wantSandbox = false,
  offline?: Offline,
): Promise<{ ok: boolean; output: string; code: number; notice?: string }> {
  const { sandbox, notice } = sandboxIn(cwd, wantSandbox);
  const cutOff = sandbox && canSandbox && !!offline;
  const r = await runShell(command, { cwd, signal, timeoutSec, sandbox, offline: cutOff ? offline : undefined });
  const output =
    `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim() +
    sandboxNote(r, sandbox) +
    (cutOff && r.code !== 0 ? offline.note : '');
  return {
    ok: r.code === 0,
    output: r.timedOut ? `${output}\n[timed out after ${timeoutSec}s]` : output,
    code: r.code,
    notice,
  };
}

/** What a write the sandbox refused looks like in a hook's or check's output. */
const SANDBOX_REFUSED = /Operation not permitted|Read-only file system|sandbox/i;

/** Added to a failed hook's or check's output when the sandbox may be why it failed. */
const SANDBOX_NOTE =
  " [sandbox: this ran in auto mode's sandbox, which only allows writes inside the project, temp and cache folders. Set sandbox = false or leave auto mode to run it outside.]";

function sandboxNote(r: ShellResult, sandboxed: boolean): string {
  return sandboxed && canSandbox && r.code !== 0 && SANDBOX_REFUSED.test(`${r.stdout}\n${r.stderr}`)
    ? SANDBOX_NOTE
    : '';
}

/** Folders already told that their hooks and checks run outside the sandbox (once per folder per run of quail). */
const toldNoSandbox = new Set<string>();

/**
 * Whether a hook or check asked to run sandboxed really does. In the home folder (or `/`) the sandbox would let it
 * write almost anywhere (sandboxRootProblem), so it runs as it did before sandboxing, and the first time says so.
 */
function sandboxIn(cwd: string, wanted = false): { sandbox: boolean; notice?: string } {
  if (!wanted || !canSandbox) return { sandbox: false };
  const problem = sandboxRootProblem(cwd);
  if (!problem) return { sandbox: true };
  if (toldNoSandbox.has(cwd)) return { sandbox: false };
  toldNoSandbox.add(cwd);
  return {
    sandbox: false,
    notice: `Hooks and checks run outside the sandbox here, as they did before auto mode sandboxed them. ${problem}`,
  };
}
