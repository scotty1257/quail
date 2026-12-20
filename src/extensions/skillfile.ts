import { randomBytes } from 'node:crypto';
import { lstatSync, mkdirSync, realpathSync, renameSync, rmSync, type Stats, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { MAX_BYTES, MAX_DESCRIPTION, NAME, parseFrontmatter, parseSkill } from '../custom/skills';
import { skillsDir } from '../paths';
import { ensurePrivateDir, PRIVATE_FILE_MODE } from '../privatefs';
import { readSmallFile } from '../util/smallfile';

/**
 * Writing the user's own skills from the Extensions page. Only `skillsDir()` (~/.config/quail/skills) is writable:
 * skills under ~/.claude, ~/.agents, plugins and projects belong to other tools or repos. Every path is checked
 * before it is touched, and a skill folder or SKILL.md that is a symlink is refused, because a write or a move
 * through it would land outside quail's folder. Errors are sentences for the page to show as they are.
 */

/** What the page edits: the skill's name (its folder), its one-line description and its Markdown body. */
export interface SkillDraft {
  name: string;
  description: string;
  body: string;
}

const TRASH = '.trash';

/** The description as the loader will read it back: whitespace runs (tabs, U+2028) collapsed, ends trimmed. */
const cleanDescription = (description: string) => description.replace(/\s+/g, ' ').trim();
/** The body as the loader will read it back: Unix line ends, ends trimmed. */
const cleanBody = (body: string) => body.replace(/\r\n?/g, '\n').trim();

/** Why a draft can't be saved, or undefined when it can. The same rules the loader applies, so a saved skill loads. */
export function skillDraftProblem(d: SkillDraft): string | undefined {
  if (!NAME.test(d.name))
    return 'A skill name is 1 to 64 lowercase letters, digits and hyphens, starting with a letter or digit.';
  if (/[\r\n]/.test(d.description)) return 'The description must be one line.';
  const description = cleanDescription(d.description);
  if (!description) return 'Add a description: it tells the model when to use the skill.';
  if (description.length > MAX_DESCRIPTION)
    return `The description is ${description.length} characters; keep it to ${MAX_DESCRIPTION}.`;
  if (Buffer.byteLength(d.body) > MAX_BYTES) return 'The skill is over 256 KB; shorten its instructions.';
  return undefined;
}

/**
 * The raw frontmatter lines of `previous` other than `name` and `description` (with their continuation lines), so
 * keys quail doesn't edit (license, allowed-tools, metadata) survive an update byte for byte.
 */
function otherFrontmatterLines(previous: string): string[] {
  const t = previous.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const fm = t.match(/^---[ \t]*\n(?:([\s\S]*?)\n)?---[ \t]*(?:\n|$)/);
  if (!fm?.[1]) return [];
  const lines = fm[1].split('\n');
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const key = lines[i].match(/^([\w-]+):/)?.[1];
    const group = [lines[i]];
    // The parser's own rule for continuation lines: indented or blank lines after a key belong to it.
    if (key)
      while (i + 1 < lines.length && (/^[ \t]/.test(lines[i + 1]) || !lines[i + 1].trim())) group.push(lines[++i]);
    if (key === 'name' || key === 'description') continue;
    kept.push(...group);
  }
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return kept;
}

/**
 * The SKILL.md text for a draft. The description is written as a JSON string, which the frontmatter parser reads
 * back exactly whatever it holds (colons, quotes, `>`, `#`). When `previous` (the file's old text) is given, its other
 * frontmatter keys are kept verbatim after name and description.
 */
export function serializeSkill(d: SkillDraft, previous?: string): string {
  const other = previous === undefined ? [] : otherFrontmatterLines(previous);
  const head = [
    '---',
    `name: ${d.name}`,
    `description: ${JSON.stringify(cleanDescription(d.description))}`,
    ...other,
    '---',
  ];
  return `${head.join('\n')}\n\n${cleanBody(d.body)}\n`;
}

/** lstat, or undefined when nothing is there. Other errors throw: an unreadable path is never treated as missing. */
function lstatOrNone(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`quail couldn't check ${path} (${(e as NodeJS.ErrnoException).code ?? 'error'}).`);
  }
}

/**
 * The skills folder's real path. A write creates it 0700 if missing; a read never creates anything, so a missing
 * folder is undefined (no such skill).
 */
function realSkillsRoot(create: boolean): string | undefined {
  if (create) ensurePrivateDir(skillsDir());
  else if (!lstatOrNone(skillsDir())) return undefined;
  return realpathSync(skillsDir());
}

/** Throws unless `path`, resolved, sits inside `root` (already a real path). */
function requireInside(root: string, path: string) {
  if (!realpathSync(path).startsWith(root + sep)) throw new Error(`${path} is outside quail's skills folder.`);
}

/**
 * A skill's folder in skillsDir(), checked: a valid name, and when it exists a real folder (not a link) inside.
 * `real` is the skills folder's real path; `dir` is under skillsDir() as configured, for messages and results.
 * `create` makes skillsDir() when it is missing (writes only); a read of a missing skillsDir() finds no folder.
 */
function skillFolder(name: string, create: boolean): { real: string; dir: string; st: Stats | undefined } {
  if (!NAME.test(name))
    throw new Error(`"${name}" isn't a skill name: use 1 to 64 lowercase letters, digits and hyphens.`);
  const real = realSkillsRoot(create);
  const dir = join(skillsDir(), name);
  if (real === undefined) return { real: '', dir, st: undefined };
  const st = lstatOrNone(dir);
  if (st?.isSymbolicLink()) throw new Error(`The skill folder ${dir} is a link; quail only edits real folders.`);
  if (st && !st.isDirectory()) throw new Error(`${dir} isn't a folder.`);
  if (st) requireInside(real, dir);
  return { real, dir, st };
}

/** An existing skill's folder and SKILL.md, both checked to be real (not links). */
function existingSkill(name: string, create: boolean): { dir: string; file: string } {
  const { dir, st } = skillFolder(name, create);
  if (!st) throw new Error(`There is no skill named "${name}" in ${skillsDir()}.`);
  const file = join(dir, 'SKILL.md');
  const fst = lstatOrNone(file);
  if (fst?.isSymbolicLink()) throw new Error(`${file} is a link; quail only edits real files.`);
  if (fst && !fst.isFile()) throw new Error(`${file} isn't a regular file.`);
  return { dir, file };
}

/** The current text of a checked SKILL.md, or undefined when the folder has none. */
function readSkillText(file: string): string | undefined {
  const found = readSmallFile(file, MAX_BYTES, { noFollow: true });
  if (!found) return undefined;
  if ('problem' in found) throw new Error(`quail couldn't read ${file}: ${found.problem}.`);
  return found.text;
}

/**
 * Writes SKILL.md by renaming a private temp file in the skill's folder over it. A rename replaces whatever is at
 * `file`, a symlink included, instead of writing through it: SKILL.md swapped for a link after the lstat check can't
 * steer the write outside skillsDir() (writePrivateFile follows links on purpose, for dotfile-managed configs).
 */
function replaceSkillFile(dir: string, file: string, text: string) {
  const tmp = join(dir, `.SKILL.md.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: PRIVATE_FILE_MODE, flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** Throws unless `text` loads back as exactly the draft: the guard against a description the parser would misread. */
function requireRoundTrip(d: SkillDraft, dir: string, text: string) {
  const loaded = parseSkill(d.name, dir, text, 'user');
  if ('reason' in loaded) throw new Error(`The skill wouldn't load: ${loaded.reason}.`);
  const same =
    loaded.name === d.name &&
    loaded.description === cleanDescription(d.description) &&
    loaded.body === cleanBody(d.body);
  if (!same) throw new Error("The skill wouldn't read back as written; check its description for unusual characters.");
}

/**
 * Creates or updates a skill in skillsDir(). Create refuses a folder that exists; update refuses one that doesn't
 * and keeps the old file's other frontmatter keys. The name can't change on update: a rename is a trash and a create.
 */
export function saveUserSkill(d: SkillDraft, mode: 'create' | 'update'): { file: string } {
  const problem = skillDraftProblem(d);
  if (problem) throw new Error(problem);
  if (mode === 'create') {
    const { dir, st } = skillFolder(d.name, true);
    if (st) throw new Error(`A skill named "${d.name}" already exists; pick another name or edit that one.`);
    const file = join(dir, 'SKILL.md');
    const text = serializeSkill(d);
    requireRoundTrip(d, dir, text);
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('The skill is over 256 KB; shorten its instructions.');
    try {
      mkdirSync(dir, { mode: 0o700 }); // not recursive: fails if another write made it in the meantime
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`A skill named "${d.name}" already exists.`);
      throw e;
    }
    try {
      replaceSkillFile(dir, file, text);
    } catch (e) {
      rmSync(dir, { recursive: true, force: true });
      throw e;
    }
    return { file };
  }
  const { dir, file } = existingSkill(d.name, true);
  const text = serializeSkill(d, readSkillText(file));
  requireRoundTrip(d, dir, text);
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('The skill is over 256 KB; shorten its instructions.');
  replaceSkillFile(dir, file, text);
  return { file };
}

/** A name for the trashed folder that isn't taken yet: `<name>-<UTC timestamp>`, with a counter on a clash. */
function freeTrashPath(trash: string, name: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let n = 0; ; n++) {
    const path = join(trash, n ? `${name}-${stamp}-${n}` : `${name}-${stamp}`);
    if (!lstatOrNone(path)) return path;
  }
}

/**
 * Moves a skill's folder to skillsDir()/.trash/<name>-<timestamp>, where the loader no longer sees it (it skips
 * folders starting with `.`) and the user can still get it back. A `.trash` that is a link is refused.
 */
export function trashUserSkill(name: string): { trashed: string } {
  const { real, dir, st } = skillFolder(name, true);
  if (!st) throw new Error(`There is no skill named "${name}" in ${skillsDir()}.`);
  const trash = join(skillsDir(), TRASH);
  const tst = lstatOrNone(trash);
  if (tst?.isSymbolicLink()) throw new Error(`${trash} is a link; quail won't move skills through it.`);
  if (tst && !tst.isDirectory()) throw new Error(`${trash} isn't a folder.`);
  if (!tst) mkdirSync(trash, { mode: 0o700 });
  requireInside(real, trash);
  const trashed = freeTrashPath(trash, name);
  renameSync(dir, trashed);
  return { trashed };
}

/** A skill in skillsDir() as the page edits it, with its SKILL.md path. A skill without a description reads as ''. */
export function readUserSkill(name: string): SkillDraft & { file: string } {
  const { file } = existingSkill(name, false);
  const text = readSkillText(file);
  if (text === undefined) throw new Error(`The skill "${name}" has no SKILL.md.`);
  const { meta, body } = parseFrontmatter(text);
  return { name, description: cleanDescription(meta.description ?? ''), body, file };
}
