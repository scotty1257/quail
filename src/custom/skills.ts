import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
 *   <project>/.quail/skills, .claude/skills, .agents/skills            once the project is trusted (/trust)
 *
 * each holding `<name>/SKILL.md`. Within user or project folders the earlier one wins a name clash; folders whose
 * names start with `.` are skipped.
 *
 * A cloned repo can ship skills that steer the model, so project skills follow the same rule as project commands'
 * shell: their SKILL.md files are part of what /trust hashes, and editing one needs /trust again.
 */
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
  source: 'user' | 'project';
}

/** A skill folder that didn't load, and why, for `quail doctor`. */
export interface SkippedSkill {
  folder: string;
  file: string;
  source: Skill['source'];
  reason: string;
}

/** Everything a scan found. */
export interface SkillScan {
  /** Loaded skills sorted by name; a project skill replaces a user skill of the same name. */
  skills: Skill[];
  skipped: SkippedSkill[];
  /** Project SKILL.md files that wait for /trust (the project isn't trusted with them as they are now). */
  waiting: string[];
}

/** Agent Skills names: lowercase letters, digits and hyphens, not starting with a hyphen. */
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A SKILL.md bigger than this (256 KB) is skipped: it would not fit a small model's context anyway. */
export const MAX_BYTES = MAX_TRUST_FILE;
/** The longest description, in characters: the list of skills goes into the model's prompt. */
export const MAX_DESCRIPTION = 200;

/**
 * Splits a Markdown file into its frontmatter and body. A small YAML subset, enough for skill, command and agent
 * files: `key: value` lines (keys may hold hyphens), single- or double-quoted values, indented continuation lines,
 * and `>` (folded) or `|` (literal) blocks. Anything else in the frontmatter is ignored rather than rejected.
 */
export function parseFrontmatter(text: string): { meta: Record<string, string>; body: string } {
  const t = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const fm = t.match(/^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/);
  if (!fm) return { meta: {}, body: t.trim() };
  const meta: Record<string, string> = {};
  const lines = (fm[1] ?? '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([\w-]+):[ \t]*(.*)$/);
    if (!m) continue;
    const more: string[] = [];
    while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) more.push(lines[++i].trim());
    while (more.length && !more[more.length - 1]) more.pop();
    meta[m[1]] = scalarValue(m[2].trim(), more);
  }
  return { meta, body: t.slice(fm[0].length).trim() };
}

/** A frontmatter value from its first line and its (trimmed) continuation lines. */
function scalarValue(first: string, more: string[]): string {
  const block = first.match(/^([>|])[+-]?\d*$/);
  if (block) return block[1] === '|' ? more.join('\n') : more.filter(Boolean).join(' ');
  const value = [first, ...more].filter(Boolean).join(' ');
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

/** A description cut to one line of at most 200 characters. */
function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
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

/** The skill a SKILL.md describes, or why it is skipped. */
export function parseSkill(
  folder: string,
  dir: string,
  text: string,
  source: Skill['source'],
): Skill | { reason: string } {
  if (Buffer.byteLength(text) > MAX_BYTES) return { reason: "it's over 256 KB" };
  const { meta, body } = parseFrontmatter(text);
  const name = meta.name?.trim() || folder;
  if (!NAME.test(name))
    return { reason: `its name "${name}" isn't 1–64 lowercase letters, digits and hyphens (set name: in SKILL.md)` };
  const description = oneLine(meta.description ?? '');
  if (!description) return { reason: 'no description in its frontmatter (add description: …)' };
  return { name, description, dir, file: join(dir, 'SKILL.md'), body, source };
}

/** Where a skill name was first loaded from: its folder as shown to the user, and the skill folder's real path. */
interface Seen {
  label: string;
  real: string;
}

/**
 * Reads every skill folder in `root` with `read`, adding what loads to `into` and what doesn't to `skipped`. `seen`
 * maps each name already loaded from this source's folders to where it came from, so a later folder never replaces an
 * earlier one. A later folder that is a link to the same skill (installers keep one copy in ~/.agents/skills and link
 * it from ~/.claude/skills) is dropped silently: it is not a clash to fix.
 */
function collect(
  root: string,
  label: string,
  source: Skill['source'],
  read: (file: string, folder: string) => Found,
  into: Map<string, Skill>,
  seen: Map<string, Seen>,
  skipped: SkippedSkill[],
) {
  for (const folder of skillFolders(root)) {
    const dir = join(root, folder);
    const file = join(dir, 'SKILL.md');
    const found = read(file, folder);
    if (!found) continue;
    const skill = 'text' in found ? parseSkill(folder, dir, found.text, source) : found;
    if ('reason' in skill) {
      skipped.push({ folder, file, source, reason: skill.reason });
    } else {
      const first = seen.get(skill.name);
      const real = realPath(dir);
      if (!first) {
        seen.set(skill.name, { label, real });
        into.set(skill.name, skill);
      } else if (first.real === real) {
        // The same skill reached through a link: nothing to report.
      } else if (first.label === label) {
        skipped.push({ folder, file, source, reason: `another ${source} skill is already named "${skill.name}"` });
      } else {
        const reason = `a skill named "${skill.name}" already loaded from ${first.label}`;
        skipped.push({ folder, file, source, reason });
      }
    }
  }
}

/**
 * Every skill for `cwd`, the folders that didn't load and why, and the project skills waiting for /trust. Never
 * throws. Project skills are parsed from the same text /trust's hash was checked against, so a file changed between
 * the check and the read can't slip in.
 */
export function scanSkills(cwd: string): SkillScan {
  const byName = new Map<string, Skill>();
  const skipped: SkippedSkill[] = [];
  const waiting: string[] = [];
  const userSeen = new Map<string, Seen>();
  for (const dir of userSkillDirs()) collect(dir, tildify(dir), 'user', readUserSkill, byName, userSeen, skipped);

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
    collect(root, dir, 'project', read, byName, projectSeen, skipped);
  }
  const skills = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { skills, skipped, waiting };
}

/** The skills for `cwd`, sorted by name: the user's, and the project's once it is trusted. */
export function loadSkills(cwd: string): Skill[] {
  return scanSkills(cwd).skills;
}
