import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import chalk from 'chalk';
import { structuredPatch } from 'diff';
import { z } from 'zod';
import { defineTool, type ToolContext } from './registry';
import { displayPath, isInside, rel, resolvePath } from './fs';

// ── undo stack ──────────────────────────────────────────────────────────────

const undoStack: { path: string; before: string | null }[] = [];

export async function undoLast(): Promise<string | undefined> {
  const last = undoStack.pop();
  if (!last) return;
  if (last.before === null) await unlink(last.path).catch(() => {});
  else await writeFile(last.path, last.before);
  return last.path;
}

async function readMaybe(p: string): Promise<string | null> {
  try {
    return await readFile(p, 'utf8');
  } catch {
    return null;
  }
}

async function commit(abs: string, before: string | null, after: string) {
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, after);
  undoStack.push({ path: abs, before });
}

// ── diff rendering ──────────────────────────────────────────────────────────

export function renderDiff(path: string, before: string, after: string, maxLines = 60): { text: string; added: number; removed: number } {
  const patch = structuredPatch(path, path, before, after, '', '', { context: 2 });
  const out: string[] = [];
  let added = 0;
  let removed = 0;
  for (const h of patch.hunks) {
    let oldN = h.oldStart;
    let newN = h.newStart;
    if (out.length) out.push(chalk.dim('   ⋮'));
    for (const line of h.lines) {
      const body = line.slice(1);
      if (line[0] === '+') {
        added++;
        out.push(chalk.bgHex('#16301f').hex('#9be9a8')(`${String(newN++).padStart(4)} + ${body}`));
      } else if (line[0] === '-') {
        removed++;
        out.push(chalk.bgHex('#3a1a1d').hex('#ffa198')(`${String(oldN++).padStart(4)} - ${body}`));
      } else if (line[0] === ' ') {
        out.push(chalk.dim(`${String(newN).padStart(4)}   ${body}`));
        oldN++;
        newN++;
      }
    }
  }
  if (out.length > maxLines) {
    const hidden = out.length - maxLines;
    out.length = maxLines;
    out.push(chalk.dim(`   … ${hidden} more diff lines`));
  }
  return { text: out.join('\n'), added, removed };
}

// ── matching ────────────────────────────────────────────────────────────────

type Match = { ok: true; result: string; fuzzy: boolean; count: number } | { ok: false; error: string };

/** Exact match first; then a whitespace-tolerant line match (small models drift on indentation). */
export function applyEdit(text: string, oldStr: string, newStr: string, replaceAll = false): Match {
  if (oldStr === '') return { ok: false, error: 'old_string is empty. Use write_file to create a file.' };
  const count = text.split(oldStr).length - 1;
  if (count === 1 || (count > 1 && replaceAll)) {
    return { ok: true, result: replaceAll ? text.split(oldStr).join(newStr) : text.replace(oldStr, () => newStr), fuzzy: false, count };
  }
  if (count > 1)
    return { ok: false, error: `old_string appears ${count} times. Include more surrounding lines to make it unique, or set replace_all.` };

  const lines = text.split('\n');
  const want = oldStr.replace(/\n$/, '').split('\n').map((l) => l.trim());
  const hits: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) {
    if (want.every((w, j) => lines[i + j].trim() === w)) hits.push(i);
  }
  if (hits.length !== 1) {
    return {
      ok: false,
      error:
        hits.length === 0
          ? 'old_string not found. Re-read the file and copy the exact lines (including indentation).'
          : `old_string matches ${hits.length} places when ignoring whitespace. Include more context.`,
    };
  }
  // Re-indent the replacement relative to the file's actual indentation.
  const i = hits[0];
  const actualIndent = lines[i].match(/^\s*/)![0];
  const givenIndent = oldStr.split('\n')[0].match(/^\s*/)![0];
  const newLines = newStr.replace(/\n$/, '').split('\n').map((l) => (l.startsWith(givenIndent) ? actualIndent + l.slice(givenIndent.length) : l));
  lines.splice(i, want.length, ...newLines);
  return { ok: true, result: lines.join('\n'), fuzzy: true, count: 1 };
}

const outsideCheck = (path: string, ctx: ToolContext) => {
  const abs = resolvePath(ctx.cwd, path);
  return isInside(ctx.cwd, abs) ? undefined : `writes outside the project (${displayPath(ctx.cwd, abs)})`;
};

// ── tools ───────────────────────────────────────────────────────────────────

export const editFileTool = defineTool({
  name: 'edit_file',
  description:
    'Edit a file by replacing old_string with new_string. old_string must match the file exactly once (copy it from read_file without line numbers). Read the file first.',
  schema: z.object({
    path: z.string().describe('File path'),
    old_string: z.string().describe('Exact existing text to replace'),
    new_string: z.string().describe('Replacement text'),
    replace_all: z.boolean().optional().describe('Replace every occurrence'),
  }),
  risk: 'write',
  label: (a) => rel(a.path),
  alwaysAsk: (a, ctx) => outsideCheck(a.path, ctx),
  async preview(a, ctx) {
    const abs = resolvePath(ctx.cwd, a.path);
    const before = await readMaybe(abs);
    if (before === null) return;
    const m = applyEdit(before, a.old_string, a.new_string, a.replace_all);
    return m.ok ? renderDiff(a.path, before, m.result).text : undefined;
  },
  async run(a, ctx) {
    const abs = resolvePath(ctx.cwd, a.path);
    const before = await readMaybe(abs);
    if (before === null) return { output: `File not found: ${a.path}. Use write_file to create it.`, isError: true, summary: 'not found' };
    const m = applyEdit(before, a.old_string, a.new_string, a.replace_all);
    if (!m.ok) return { output: m.error, isError: true, summary: 'no match' };
    await commit(abs, before, m.result);
    const d = renderDiff(a.path, before, m.result);
    return {
      output: `Edited ${a.path}${m.fuzzy ? ' (matched ignoring whitespace)' : ''}${m.count > 1 ? ` — ${m.count} replacements` : ''}.`,
      summary: `${chalk.green(`+${d.added}`)} ${chalk.red(`-${d.removed}`)}`,
      display: d.text,
    };
  },
});

export const writeFileTool = defineTool({
  name: 'write_file',
  description: 'Create a new file or completely overwrite one. Prefer edit_file for changes to existing files.',
  schema: z.object({
    path: z.string().describe('File path'),
    content: z.string().describe('Full file content'),
  }),
  risk: 'write',
  label: (a) => rel(a.path),
  alwaysAsk: (a, ctx) => outsideCheck(a.path, ctx),
  async preview(a, ctx) {
    const before = (await readMaybe(resolvePath(ctx.cwd, a.path))) ?? '';
    return renderDiff(a.path, before, a.content, 40).text;
  },
  async run(a, ctx) {
    const abs = resolvePath(ctx.cwd, a.path);
    const before = await readMaybe(abs);
    await commit(abs, before, a.content);
    const d = renderDiff(a.path, before ?? '', a.content, 40);
    const lines = a.content.split('\n').length;
    return {
      output: `${before === null ? 'Created' : 'Wrote'} ${a.path} (${lines} lines).`,
      summary: before === null ? `created, ${lines} lines` : `${chalk.green(`+${d.added}`)} ${chalk.red(`-${d.removed}`)}`,
      display: d.text,
    };
  },
});
