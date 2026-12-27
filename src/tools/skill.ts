import { type Dirent, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type { Skill } from '../custom/skills';
import { realRoot, realTarget, within } from '../pathutil';
import { countOf } from '../util/count';
import { readSmallFile } from '../util/smallfile';
import { defineTool, type ToolDef, traitsFor, truncate } from './registry';
import { secretReadReason } from './sensitive';

/** The tool's name; subagents are never given it (see createAgentSession). */
export const SKILL_TOOL = 'skill';

/** How many of a skill's other files `skill(name)` lists, and how many folders deep it looks. */
const MAX_LISTED = 50;
const MAX_DEPTH = 4;
/** The largest bundled file `skill(name, file)` reads (1 MB); its text is then cut like read_file's output. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_OUTPUT_CHARS = 30000;
/** Folders a skill's file list leaves out. */
const SKIPPED_DIRS = new Set(['node_modules', '.git', '__pycache__', '.venv', 'venv']);

/**
 * The skill's other files, relative to its folder and sorted, at most MAX_LISTED (plus whether there were more).
 * Symlinked folders are listed but not entered, so the walk stays inside the skill; it stops at the cap and goes at
 * most MAX_DEPTH folders down, so a skill shipping a huge tree costs little.
 */
export function skillFiles(dir: string): { files: string[]; more: boolean } {
  const files: string[] = [];
  let more = false;
  const walk = (sub: string, depth: number) => {
    if (more) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(join(dir, sub), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const path = sub ? `${sub}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIPPED_DIRS.has(e.name)) walk(path, depth + 1);
        if (more) return;
        continue;
      }
      if (path === 'SKILL.md' || e.name === '.DS_Store') continue;
      if (files.length >= MAX_LISTED) {
        more = true;
        return;
      }
      files.push(path);
    }
  };
  walk('', 0);
  return { files, more };
}

/**
 * Where `file` really is inside the skill's folder, or why it is refused. Fails closed: an absolute path, a `..` part,
 * a path that can't be resolved, or one whose real path (symlinks followed) leaves the skill's folder is refused, and
 * for a project skill so is one that leaves the project (a project's skills folder can itself be a link out).
 */
export function skillFilePath(skill: Skill, file: string, cwd: string): { real: string } | { refused: string } {
  const outside = `${file} is outside the skill's folder. Name a file inside it, relative to it, like scripts/run.sh.`;
  if (isAbsolute(file) || file.startsWith('~') || /^[A-Za-z]:/.test(file)) return { refused: outside };
  if (file.split(/[\\/]/).includes('..')) return { refused: outside };
  const realDir = realTarget(skill.dir);
  const real = realTarget(resolve(skill.dir, file));
  if (!realDir || !real) return { refused: `quail can't tell where ${file} leads, so it isn't read.` };
  if (!within(realDir, real)) return { refused: outside };
  if (skill.source === 'project' && !within(realRoot(cwd), real))
    return { refused: `${file} leads outside the project, so it isn't read.` };
  return { real };
}

/** The listing that ends `skill(name)`'s output and the not-found error. */
function filesLine(skill: Skill): string {
  const { files, more } = skillFiles(skill.dir);
  if (!files.length) return 'This skill has no other files.';
  const list = files.map((f) => `- ${f}`).join('\n');
  return `Other files in this skill (read one with skill and file):\n${list}${more ? `\n… more not shown` : ''}`;
}

/** `skill(name)`: the instructions, the folder (scripts in it run from there) and the other files. */
function loadSkill(skill: Skill): string {
  return [`# Skill: ${skill.name}`, `Folder: ${skill.dir}`, '', skill.body, '', filesLine(skill)].join('\n');
}

/** `skill(name, file)`: one bundled file's text, or an error result. */
function readSkillFile(skill: Skill, file: string, cwd: string) {
  const where = skillFilePath(skill, file, cwd);
  if ('refused' in where) return { output: where.refused, isError: true, summary: 'refused' };
  let isDir = false;
  try {
    isDir = statSync(where.real).isDirectory();
  } catch {}
  if (isDir) return { output: `${file} is a folder.\n${filesLine(skill)}`, isError: true, summary: 'is a folder' };
  // The checked real path has no symlink in it; O_NOFOLLOW refuses one put in its last part since.
  const read = readSmallFile(where.real, MAX_FILE_BYTES, { noFollow: true });
  if (!read) return { output: `No file ${file} in skill ${skill.name}.\n${filesLine(skill)}`, isError: true };
  // The file could have been swapped for a link out between the check and the read: check again, and refuse a change.
  const again = skillFilePath(skill, file, cwd);
  if (!('real' in again) || again.real !== where.real || realTarget(where.real) !== where.real)
    return { output: `${file} changed while it was read, so it isn't shown.`, isError: true, summary: 'refused' };
  if ('problem' in read) return { output: `Couldn't read ${file}: ${read.problem}.`, isError: true };
  if (read.text.includes('\u0000')) return { output: 'Binary file; not shown.', isError: true, summary: 'binary' };
  const lines = read.text.split('\n').length;
  return { output: truncate(read.text, MAX_OUTPUT_CHARS), summary: countOf(lines, 'line') };
}

/**
 * What a `skill(name, file)` call reads that must not leave the machine, for the egress guard: a secret location or an
 * environment file, judged on the real path as read_file's taint is. Being outside the project doesn't count here.
 * The arguments are raw (a saved conversation is scanned too): a call whose name or file isn't a string never ran, so
 * it reads nothing. Nothing either for `skill(name)` (its SKILL.md was checked when it loaded) or a refused path. A file
 * read through a skill this session doesn't have (deleted since a saved conversation) counts: quail can't see what it
 * was, so it fails closed.
 */
export function skillReadTaint(
  byName: ReadonlyMap<string, Skill>,
  args: Record<string, unknown>,
  cwd: string,
): string | undefined {
  const { name, file } = args;
  if (typeof name !== 'string' || typeof file !== 'string' || !file.trim()) return;
  const skill = byName.get(name.trim().toLowerCase());
  if (!skill) return `read ${file} through the skill tool, which quail can't check now`;
  const where = skillFilePath(skill, file.trim(), cwd);
  if ('refused' in where) return;
  const read = secretReadReason(where.real, cwd);
  return read && `read ${read} through the skill tool`;
}

/**
 * The `skill` tool, declared only when skills loaded. Its description carries every skill's name and one-line
 * description, so it is built once per session from a fixed list and never changes (the tool schemas are part of
 * the cached prefix): a skill added mid-session shows up at the next start. It is a core tool, not a long-tail one,
 * because the model has to see the list to know when to call it. Risk is safe. Reading a skill's files outside the
 * project doesn't taint the conversation (skills are the user's own or a trusted project's, and every read stays
 * inside the skill's folder), but reading a secret or an environment file through it does (see skillReadTaint).
 */
export function skillTool(skills: Skill[]): ToolDef {
  const byName = new Map(skills.map((s) => [s.name, s]));
  const names = skills.map((s) => s.name).join(', ');
  return defineTool({
    name: SKILL_TOOL,
    description: [
      "Load a skill's instructions. Before you start a task that matches a skill, call this with its name and follow what it says.",
      `Skills: ${skills.map((s) => `${s.name} — ${s.description}`).join(' | ')}`,
    ].join('\n'),
    schema: z.object({
      name: z.string().describe('The skill'),
      file: z.string().optional().describe("One of the skill's other files, relative to its folder"),
    }),
    risk: 'safe',
    traits: traitsFor({ readsOnly: () => true }),
    readTaint: (args, cwd) => skillReadTaint(byName, args, cwd),
    label: (a) => (a.file ? `${a.name}: ${a.file}` : a.name),
    async run({ name, file }, ctx) {
      const skill = byName.get(name.trim().toLowerCase());
      if (!skill)
        return { output: `No skill named "${name}". Skills: ${names}.`, isError: true, summary: 'unknown skill' };
      if (file?.trim()) return readSkillFile(skill, file.trim(), ctx.cwd);
      return { output: loadSkill(skill), summary: 'loaded' };
    },
  });
}
