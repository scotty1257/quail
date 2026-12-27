import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { enabledPlugins, readPluginFile } from '../extensions/plugins';
import { readExtensionState, skillItemId } from '../extensions/state';
import { realPath } from '../lsp/find';
import { userSkillDirs } from '../paths';
import { isProjectTrusted, MAX_TRUST_FILE, projectSkillDirs, skillFolders, trustFiles } from '../settings';
import { tildify } from '../util/format';
import { readSmallFile } from '../util/smallfile';

/**
 * Skills in the Agent Skills format Claude Code uses: a folder holding `SKILL.md`, which starts with YAML frontmatter
 * (`name`, `description`, and keys quail ignores such as `license` or `allowed-tools`) followed by Markdown
 * instructions. Any other file in the folder (scripts, references) belongs to the skill.
 *
 *   ~/.config/quail/skills, ~/.claude/skills, ~/.agents/skills          always
 *   the skills/ folder of each Claude Code plugin turned on in quail     always, in plugin id order
 *   <project>/.quail/skills, .claude/skills, .agents/skills            once the project is trusted (/trust)
 *
 * each holding `<name>/SKILL.md`. Within user (and plugin) or project folders the earlier one wins a name clash;
 * folders whose names start with `.` are skipped. A skill turned off on the Extensions page is dropped before clashes
 * are settled, so the next folder's skill of that name loads instead.
 *
 * A cloned repo can ship skills that steer the model, so project skills follow the same rule as project commands'
 * shell: their SKILL.md files are part of what /trust hashes, and editing one needs /trust again.
 */
/** Which folder a skill came from: the part of its on/off id (`skill:<origin>/<name>`) before the name. */
export type SkillOrigin = 'user' | 'claude' | 'agents' | `plugin:${string}` | 'project';

export interface Skill {
  name: string;
  /** One line of at most 200 characters: the list of skills goes into the model's prompt. */
  description: string;
  /** The skill's folder, where its other files live. */
  dir: string;
  /** Its SKILL.md. */
  file: string;
  /** The Markdown after the frontmatter. */
  body: string;
  /** Trust: a project skill waits for /trust; a user or enabled plugin skill is the user's own. */
  source: 'user' | 'project' | 'plugin';
  origin: SkillOrigin;
}

/** A skill folder that didn't load, and why, for `quail doctor`. */
export interface SkippedSkill {
  folder: string;
  file: string;
  source: Skill['source'];
  origin: SkillOrigin;
  reason: string;
}

/** Everything a scan found. */
export interface SkillScan {
  /** Loaded skills sorted by name; a project skill replaces a user skill of the same name. */
  skills: Skill[];
  skipped: SkippedSkill[];
  /** Project SKILL.md files that wait for /trust (the project isn't trusted with them as they are now). */
  waiting: string[];
  /** Skills that would load but are turned off on the Extensions page, sorted by name. */
  disabled: Skill[];
  /**
   * Skills that parsed but lost a name clash, with why: to an earlier user or plugin folder (these are in `skipped`
   * too, for doctor) or to a project skill that replaces them. The Extensions page lists them with that note.
   */
  shadowed: { skill: Skill; reason: string }[];
}

/** Agent Skills names: lowercase letters, digits and hyphens, not starting with a hyphen. */
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A SKILL.md bigger than this (256 KB) is skipped: it would not fit a small model's context anyway. */
export const MAX_BYTES = MAX_TRUST_FILE;
/** The longest description, in characters: the list of skills goes into the model's prompt. */
export const MAX_DESCRIPTION = 200;

/** One key of a file's frontmatter: the text after its colon, and the lines after that up to the next key, as written. */
interface Entry {
  key: string;
  first: string;
  rest: string[];
}

/** A Markdown file's frontmatter keys in order and the text after them; no `entries` for a file without frontmatter. */
function splitFrontmatter(text: string): { entries?: Entry[]; body: string } {
  const t = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const fm = t.match(/^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/);
  if (!fm) return { body: t.trim() };
  const entries: Entry[] = [];
  for (const line of atMargin((fm[1] ?? '').split('\n'))) {
    const m = line.match(/^(["']?)([\w-]+)\1[ \t]*:[ \t]*(.*)$/);
    if (m) entries.push({ key: m[2], first: m[3].trim(), rest: [] });
    else entries.at(-1)?.rest.push(line);
  }
  return { entries, body: t.slice(fm[0].length).trim() };
}

/** Frontmatter lines without the indent of the first key, which YAML allows when every key has it. */
function atMargin(lines: string[]): string[] {
  const indent = lines.find((l) => /^[ \t]*[^\s#]/.test(l))?.match(/^[ \t]*/)?.[0] ?? '';
  return indent ? lines.map((l) => (l.startsWith(indent) ? l.slice(indent.length) : l)) : lines;
}

/**
 * Splits a Markdown file into its frontmatter and body. A small YAML subset, enough for skill, command and agent
 * files: `key: value` lines (keys may hold hyphens), single- or double-quoted values, indented continuation lines,
 * and `>` (folded) or `|` (literal) blocks. Anything else in the frontmatter is ignored rather than rejected. A value
 * is text: readList reads a list.
 */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const { entries = [], body } = splitFrontmatter(text);
  const meta: Record<string, string> = {};
  for (const { key, first, rest } of entries) {
    const more = indented(rest).map((l) => l.trim());
    while (more.length && !more[more.length - 1]) more.pop();
    meta[key] = scalarValue(first, more);
  }
  return { meta, body };
}

/** The lines YAML reads as more of a value that has begun: up to the first that is neither indented nor blank. */
function indented(rest: string[]): string[] {
  const end = rest.findIndex((l) => l.trim() && !/^[ \t]/.test(l));
  return end < 0 ? rest : rest.slice(0, end);
}

/** A frontmatter value from its first line and its (trimmed) continuation lines. */
function scalarValue(first: string, more: string[]): string {
  const block = first.match(/^([>|])[+\-\d]*(?:[ \t]+#.*)?$/);
  if (block) return block[1] === '|' ? more.join('\n') : more.filter(Boolean).join(' ');
  // After a quoted value a `#` can only start a comment. After a plain one it is kept: "closes issue #12".
  const value = [first, ...more]
    .filter(Boolean)
    .join(' ')
    .replace(/^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')[ \t]+#.*$/, '$1');
  if (value.length >= 2 && value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * Text without the YAML comment that ends it, for a value that never holds a ` #` of its own (a model, a tool, a
 * `think:` word).
 */
export const withoutComment = (text: string) => text.replace(/(^|\s)#.*$/, '').trim();

/** What a list in a file's frontmatter says: its names, or undefined when the file doesn't have it or gives it no value. */
export type ListRead = string[] | 'unreadable' | undefined;

/** A key as readList takes it: `disallowedTools`, `disallowed-tools` and `disallowed_tools` are one. */
const plainKey = (key: string) => key.toLowerCase().replace(/[-_]/g, '');

/**
 * The names a frontmatter key lists: `a, b`, `[a, b]` on one line or several, or one `- a` per line. `key` is in small
 * letters without dashes.
 *
 * Read strictly, because an agent's `tools` is what it may use: a commented-out name isn't listed (a list with nothing
 * else is empty, not missing), `Bash(ls, Write)` is one name, and what isn't a plain list is `unreadable`: a map such
 * as `write_file: false`, a list in a list, a list indented under another key, a frontmatter that is never closed. The
 * caller must give no tools for it, never fall back to more than was asked for.
 */
export function readList(text: string, key: string): ListRead {
  const lists = listsNamed(text, key);
  return lists === 'unreadable' ? lists : lists.at(-1);
}

/** readList for a list of what is not allowed: the names of every line with this key, since each of them is a ban. */
export function readEveryList(text: string, key: string): ListRead {
  const lists = listsNamed(text, key);
  if (lists === 'unreadable' || lists.includes('unreadable')) return 'unreadable';
  return lists.length ? lists.flatMap((l) => l ?? []) : undefined;
}

/** The list of each line with this key, in order. */
function listsNamed(text: string, key: string): ListRead[] | 'unreadable' {
  const { entries, body } = splitFrontmatter(text);
  const named = (line: string) => plainKey(line.match(/^[ \t]*(["']?)([\w-]+)\1[ \t]*:/)?.[2] ?? '') === key;
  if (!entries) return /^---[ \t]*\n/.test(body) && body.split('\n').some(named) ? 'unreadable' : [];
  // Under a key that already has a plain value, an indented `tools:` is a slip, not that key's own.
  if (entries.some((e) => /^[^"'>|[{#]/.test(e.first) && indented(e.rest).some(named))) return 'unreadable';
  return entries.filter((e) => plainKey(e.key) === key).map(listOf);
}

/** The names one key lists. */
function listOf(entry: Entry): ListRead {
  const first = withoutComment(entry.first);
  // A `- a` line or a closing `]` need not be indented, so a list that is still open takes every line up to the next key.
  const open = !first || /^\[[^\]]*$/.test(first);
  const lines = [first, ...(open ? entry.rest : indented(entry.rest)).map(withoutComment)].filter(Boolean);
  if (!lines.length) return commentedOut(entry) ? [] : undefined;
  if (/^[>|][+\-\d]*$/.test(lines[0])) lines.shift();
  const dashed = lines.every((l) => /^-\s/.test(l));
  const value = dashed ? lines.map((l) => l.slice(1)).join(',') : lines.join(' ').replace(/^\[|\]$/g, '');
  const names = value.match(/(?:\([^)]*\)?|[^,(])+/g) ?? [];
  if (names.some((n) => /[[\]{}]|:(\s|$)/.test(n.replace(/\(.*$/, '')))) return 'unreadable';
  return names.map((n) => n.trim().replace(/^["'`]|["'`]$/g, '')).filter(Boolean);
}

/** Whether a key without a value has comments where its list would be; one at the margin may be about the next key. */
function commentedOut({ first, rest }: Entry): boolean {
  return first.startsWith('#') || rest.some((l) => /^(?:[ \t]+#|#[ \t]*-[ \t])/.test(l));
}

/** Text on one line: a description is a row in a menu, and part of a tool's description. */
export const onOneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** A description cut to one line of at most 200 characters. */
function oneLine(text: string): string {
  const line = onOneLine(text);
  return line.length <= MAX_DESCRIPTION ? line : `${line.slice(0, MAX_DESCRIPTION - 1).trimEnd()}…`;
}

/** A folder's SKILL.md read, or why it couldn't be; undefined when the folder holds no SKILL.md (not a skill). */
type Found = { text: string } | { reason: string } | undefined;

/** Reads a user skill's SKILL.md from disk, never past MAX_BYTES (a symlink to /dev/zero would read forever). */
function readUserSkill(file: string): Found {
  const found = readSmallFile(file, MAX_BYTES);
  if (!found) return undefined;
  return 'text' in found ? { text: found.text } : { reason: found.problem };
}

/**
 * Reads a plugin skill's SKILL.md only from inside the plugin's folder (see readPluginFile): unlike the user's own
 * folders, a plugin's links are someone else's, and one out of it is refused.
 */
function readPluginSkill(root: string, file: string): Found {
  const found = readPluginFile(root, file, MAX_BYTES);
  if (!found) return undefined;
  return 'text' in found ? { text: found.text } : { reason: found.problem };
}

/** The skill a SKILL.md describes, or why it is skipped. */
export function parseSkill(
  folder: string,
  dir: string,
  text: string,
  source: Skill['source'],
  origin: SkillOrigin = source === 'project' ? 'project' : 'user',
): Skill | { reason: string } {
  if (Buffer.byteLength(text) > MAX_BYTES) return { reason: "it's over 256 KB" };
  const { meta, body } = parseFrontmatter(text);
  const name = meta.name?.trim() || folder;
  if (!NAME.test(name)) {
    // Shown only when it is one word: a cloned repo's file could put a message of its own there, at any length.
    const shown = /^[\w-]{1,64}$/.test(name) ? ` "${name}"` : '';
    return { reason: `its name${shown} isn't 1–64 lowercase letters, digits and hyphens (set name: in SKILL.md)` };
  }
  const description = oneLine(meta.description ?? '');
  if (!description) return { reason: 'no description in its frontmatter (add description: …)' };
  return { name, description, dir, file: join(dir, 'SKILL.md'), body, source, origin };
}

/** Where a skill name was first loaded from: its folder as shown to the user, and the skill folder's real path. */
interface Seen {
  label: string;
  real: string;
}

/** One skill folder root being read: what its skills are labelled with, and where they count as coming from. */
interface Root {
  root: string;
  label: string;
  source: Skill['source'];
  origin: SkillOrigin;
}

/** What one scan collects into, shared by every folder it reads. */
interface Collected {
  byName: Map<string, Skill>;
  skipped: SkippedSkill[];
  disabled: Skill[];
  shadowed: { skill: Skill; reason: string }[];
  /** The `skill:<origin>/<name>` ids turned off on the Extensions page. */
  off: Set<string>;
}

/**
 * Reads every skill folder in `r.root` with `read`, adding what loads to `into.byName` and what doesn't to
 * `into.skipped`. A skill turned off is set aside in `into.disabled` before any clash check, so the next folder's skill
 * of that name can load. `seen` maps each name already loaded from this kind of source (user and plugin folders share
 * one, the project's another) to where it came from, so a later folder never replaces an earlier one. A later folder
 * that is a link to the same skill (installers keep one copy in ~/.agents/skills and link it from ~/.claude/skills) is
 * dropped silently: it is not a clash to fix. A project skill replaces a user or plugin skill of the same name.
 */
function collect(r: Root, read: (file: string, folder: string) => Found, seen: Map<string, Seen>, into: Collected) {
  const { root, label, source, origin } = r;
  for (const folder of skillFolders(root)) {
    const dir = join(root, folder);
    const file = join(dir, 'SKILL.md');
    const found = read(file, folder);
    if (!found) continue;
    const skill = 'text' in found ? parseSkill(folder, dir, found.text, source, origin) : found;
    if ('reason' in skill) {
      into.skipped.push({ folder, file, source, origin, reason: skill.reason });
      continue;
    }
    if (into.off.has(skillItemId(origin, skill.name))) {
      into.disabled.push(skill);
      continue;
    }
    const first = seen.get(skill.name);
    const real = realPath(dir);
    if (!first) {
      seen.set(skill.name, { label, real });
      const replaced = into.byName.get(skill.name);
      if (replaced) into.shadowed.push({ skill: replaced, reason: `the project skill in ${label} replaces it` });
      into.byName.set(skill.name, skill);
    } else if (first.real === real) {
      // The same skill reached through a link: nothing to report.
    } else {
      const reason =
        first.label === label
          ? `another ${source} skill is already named "${skill.name}"`
          : `a skill named "${skill.name}" already loaded from ${first.label}`;
      into.skipped.push({ folder, file, source, origin, reason });
      into.shadowed.push({ skill, reason });
    }
  }
}

/** The origin of each folder userSkillDirs() lists, in its order: quail's own, Claude Code's, then ~/.agents. */
const USER_ORIGINS: SkillOrigin[] = ['user', 'claude', 'agents'];

const byName = (a: Skill, b: Skill) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * Every skill for `cwd`, the folders that didn't load and why, the project skills waiting for /trust, and the skills
 * turned off or shadowed (for the Extensions page). With no `cwd` (the Extensions page outside a conversation) only
 * the user's and plugins' skills are read. Never throws. The Extensions state is read once, so one scan never
 * mixes two versions of it. Project skills are parsed from the same text /trust's hash was checked against, so a file
 * changed between the check and the read can't slip in.
 */
export function scanSkills(cwd: string | undefined): SkillScan {
  const state = readExtensionState();
  const into: Collected = { byName: new Map(), skipped: [], disabled: [], shadowed: [], off: new Set(state.disabled) };
  const waiting: string[] = [];
  const userSeen = new Map<string, Seen>();
  userSkillDirs().forEach((dir, i) => {
    const r: Root = { root: dir, label: tildify(dir), source: 'user', origin: USER_ORIGINS[i] ?? 'user' };
    collect(r, readUserSkill, userSeen, into);
  });
  for (const p of enabledPlugins(state)) {
    if (!p.skillsDir) continue;
    const r: Root = { root: p.skillsDir, label: `the plugin ${p.id}`, source: 'plugin', origin: `plugin:${p.id}` };
    collect(r, (file) => readPluginSkill(p.root, file), userSeen, into);
  }

  if (cwd !== undefined) collectProject(cwd, into, waiting);
  const skills = [...into.byName.values()].sort(byName);
  return { skills, skipped: into.skipped, waiting, disabled: into.disabled.sort(byName), shadowed: into.shadowed };
}

/** The project's skills into `into` once it is trusted with them; until then their files go in `waiting`. */
function collectProject(cwd: string, into: Collected, waiting: string[]): void {
  const files = trustFiles(cwd);
  const trusted = isProjectTrusted(cwd, files) ? new Map(files.map((f) => [f.path, f])) : undefined;
  const projectSeen = new Map<string, Seen>();
  for (const dir of projectSkillDirs(cwd)) {
    const root = join(cwd, dir);
    if (!trusted) {
      for (const folder of skillFolders(root)) {
        const file = join(root, folder, 'SKILL.md');
        if (existsSync(file)) waiting.push(file);
      }
      continue;
    }
    const read = (file: string, folder: string): Found => {
      const found = trusted.get(`${dir}/${folder}/SKILL.md`);
      if (found) return found.problem ? { reason: found.problem } : { text: found.text };
      return existsSync(file) ? { reason: "couldn't read it" } : undefined;
    };
    collect({ root, label: dir, source: 'project', origin: 'project' }, read, projectSeen, into);
  }
}

/** The skills for `cwd`, sorted by name: the user's, and the project's once it is trusted. Without one, the user's. */
export function loadSkills(cwd: string | undefined): Skill[] {
  return scanSkills(cwd).skills;
}
