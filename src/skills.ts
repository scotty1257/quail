import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { skillsDir } from './paths';
import { isProjectTrusted, PROJECT_SKILLS, trustFiles } from './settings';

/**
 * Skills in the Agent Skills format Claude Code uses: a folder holding `SKILL.md`, which starts with YAML frontmatter
 * (`name`, `description`, and keys quail ignores such as `license` or `allowed-tools`) followed by Markdown
 * instructions. Any other file in the folder (scripts, references) belongs to the skill.
 *
 *   ~/.config/quail/skills/<name>/SKILL.md      always
 *   <project>/.quail/skills/<name>/SKILL.md     once the project is trusted (/trust)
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
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A SKILL.md bigger than this is skipped: it would not fit a small model's context anyway. */
const MAX_BYTES = 256 * 1024;
const MAX_DESCRIPTION = 200;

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

/** Reads a user skill's SKILL.md from disk. */
function readUserSkill(file: string): Found {
  try {
    const st = statSync(file);
    if (!st.isFile()) return undefined;
    if (st.size > MAX_BYTES) return { reason: "it's over 256 KB" };
    return { text: readFileSync(file, 'utf8') };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    return { reason: `couldn't read it: ${(e as Error).message}` };
  }
}

/** Whether a folder holds a SKILL.md file, whether or not it can be read. */
function hasSkillFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/** The skill a SKILL.md describes, or why it is skipped. */
function parseSkill(folder: string, dir: string, text: string, source: Skill['source']): Skill | { reason: string } {
  if (Buffer.byteLength(text) > MAX_BYTES) return { reason: "it's over 256 KB" };
  const { meta, body } = parseFrontmatter(text);
  const name = meta.name?.trim() || folder;
  if (!NAME.test(name))
    return { reason: `its name "${name}" isn't 1–64 lowercase letters, digits and hyphens (set name: in SKILL.md)` };
  const description = oneLine(meta.description ?? '');
  if (!description) return { reason: 'no description in its frontmatter (add description: …)' };
  return { name, description, dir, file: join(dir, 'SKILL.md'), body, source };
}

/** The folder names in a directory, sorted; none when it is missing or unreadable. */
function folders(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** Reads every skill folder in `root` with `read`, adding what loads to `into` and what doesn't to `skipped`. */
function collect(
  root: string,
  source: Skill['source'],
  read: (file: string, folder: string) => Found,
  into: Map<string, Skill>,
  skipped: SkippedSkill[],
) {
  const seen = new Set<string>();
  for (const folder of folders(root)) {
    const dir = join(root, folder);
    const file = join(dir, 'SKILL.md');
    const found = read(file, folder);
    if (!found) continue;
    const skill = 'text' in found ? parseSkill(folder, dir, found.text, source) : found;
    if ('reason' in skill) {
      skipped.push({ folder, file, source, reason: skill.reason });
    } else if (seen.has(skill.name)) {
      skipped.push({ folder, file, source, reason: `another ${source} skill is already named "${skill.name}"` });
    } else {
      seen.add(skill.name);
      into.set(skill.name, skill);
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
  collect(skillsDir(), 'user', readUserSkill, byName, skipped);

  const root = join(cwd, PROJECT_SKILLS);
  const files = trustFiles(cwd);
  if (isProjectTrusted(cwd, files)) {
    const trusted = new Map(files.map((f) => [f.path, f.text]));
    const read = (file: string, folder: string): Found => {
      const text = trusted.get(`${PROJECT_SKILLS}/${folder}/SKILL.md`);
      if (text !== undefined) return { text };
      return hasSkillFile(file) ? { reason: "couldn't read it" } : undefined;
    };
    collect(root, 'project', read, byName, skipped);
  } else {
    for (const folder of folders(root)) {
      const file = join(root, folder, 'SKILL.md');
      if (hasSkillFile(file)) waiting.push(file);
    }
  }
  const skills = [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { skills, skipped, waiting };
}

/** The skills for `cwd`, sorted by name: the user's, and the project's once it is trusted. */
export function loadSkills(cwd: string): Skill[] {
  return scanSkills(cwd).skills;
}
