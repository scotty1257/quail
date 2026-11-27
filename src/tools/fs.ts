import { execFile } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { defineTool, truncate } from './registry';

const run = promisify(execFile);

export function resolvePath(cwd: string, p: string): string {
  if (p === '~' || p.startsWith('~/')) p = join(homedir(), p.slice(1));
  return isAbsolute(p) ? p : resolve(cwd, p);
}

export function displayPath(cwd: string, abs: string): string {
  const rel = relative(cwd, abs);
  if (!rel) return '.';
  if (!rel.startsWith('..')) return rel;
  return abs.startsWith(homedir()) ? `~${abs.slice(homedir().length)}` : abs;
}

/** Label-friendly path relative to where quail was started. */
export const rel = (p: string) => displayPath(process.cwd(), resolvePath(process.cwd(), p));

export const isInside = (cwd: string, abs: string) => {
  const rel = relative(cwd, abs);
  return !rel.startsWith('..') && !isAbsolute(rel);
};

const IGNORED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  'target',
  '.DS_Store',
]);

export const readFileTool = defineTool({
  name: 'read_file',
  description: 'Read a text file. Returns numbered lines. Use offset/limit for big files.',
  schema: z.object({
    path: z.string().describe('File path, relative to the working directory'),
    offset: z.number().optional().describe('First line to read (1-based)'),
    limit: z.number().optional().describe('Max lines to read (default 400)'),
  }),
  risk: 'safe',
  outputHint: 'call read_file again with offset and limit for the omitted lines (line numbers are in the output).',
  label: (a) => rel(a.path),
  async run({ path, offset = 1, limit = 400 }, ctx) {
    const abs = resolvePath(ctx.cwd, path);
    const info = await stat(abs).catch(() => undefined);
    if (!info) return { output: `File not found: ${path}`, isError: true, summary: 'not found' };
    if (info.isDirectory())
      return { output: `${path} is a directory — use list_dir.`, isError: true, summary: 'is a directory' };
    if (info.size > 5_000_000) return { output: `File too large (${info.size} bytes).`, isError: true };
    const text = await readFile(abs, 'utf8');
    if (text.includes('\u0000')) return { output: 'Binary file; not shown.', isError: true, summary: 'binary' };
    const lines = text.split('\n');
    const start = Math.max(1, Math.floor(offset));
    const slice = lines.slice(start - 1, start - 1 + limit);
    const width = String(start + slice.length).length;
    const body = slice.map((l, i) => `${String(start + i).padStart(width)}│${l}`).join('\n');
    const more =
      start - 1 + slice.length < lines.length
        ? `\n… ${lines.length - (start - 1 + slice.length)} more lines (use offset)`
        : '';
    const output = truncate(body + more, 30000);
    // Small models re-read the same files over and over; don't pay for the same content twice.
    if (ctx.inContext?.('read_file', output))
      return {
        output: `${path} (lines ${start}-${start + slice.length - 1}) is unchanged since you last read it — that output is already above in this conversation. Use it; don't read this file again unless you edit it.`,
        summary: 'already read',
      };
    return { output, summary: `${slice.length} lines` };
  },
});

export const listDirTool = defineTool({
  name: 'list_dir',
  description:
    'List files in a directory (recursively up to depth). Optional glob pattern like "**/*.ts" to find files.',
  schema: z.object({
    path: z.string().optional().describe('Directory (default ".")'),
    pattern: z.string().optional().describe('Glob filter, e.g. "**/*.py"'),
    depth: z.number().optional().describe('Recursion depth (default 2)'),
  }),
  risk: 'safe',
  label: (a) => [rel(a.path ?? '.'), a.pattern].filter(Boolean).join(' '),
  async run({ path = '.', pattern, depth = 2 }, ctx) {
    const root = resolvePath(ctx.cwd, path);
    if (pattern) {
      const { glob } = await import('node:fs/promises');
      const out: string[] = [];
      for await (const f of glob(pattern, {
        cwd: root,
        exclude: (n: string | { name: string }) => IGNORED.has(typeof n === 'string' ? n.split('/').pop()! : n.name),
      })) {
        out.push(f);
        if (out.length >= 300) break;
      }
      return { output: out.sort().join('\n') || 'No matches.', summary: `${out.length} matches` };
    }
    const lines: string[] = [];
    let count = 0;
    async function walk(dir: string, d: number, indent: string) {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (e) {
        lines.push(`${indent}(unreadable: ${(e as Error).message})`);
        return;
      }
      entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
      for (const e of entries) {
        if (count >= 400) return;
        if (IGNORED.has(e.name)) continue;
        count++;
        lines.push(`${indent}${e.name}${e.isDirectory() ? '/' : ''}`);
        if (e.isDirectory() && d > 1) await walk(join(dir, e.name), d - 1, indent + '  ');
      }
    }
    await walk(root, depth, '');
    if (count >= 400) lines.push('… (truncated)');
    return { output: lines.join('\n') || '(empty)', summary: `${count} entries` };
  },
});

export const grepTool = defineTool({
  name: 'grep',
  description: 'Search file contents with a regex. Returns file:line:text matches.',
  schema: z.object({
    pattern: z.string().describe('Regular expression'),
    path: z.string().optional().describe('File or directory to search (default ".")'),
    glob: z.string().optional().describe('Only files matching this glob, e.g. "*.ts"'),
  }),
  outputHint: 'narrow the pattern, or restrict it with path or glob — or read the saved file.',
  risk: 'safe',
  label: (a) => `"${a.pattern}"${a.path ? ` in ${rel(a.path)}` : ''}`,
  async run({ pattern, path = '.', glob }, ctx) {
    const target = resolvePath(ctx.cwd, path);
    const args = ['--line-number', '--no-heading', '--color=never', '--max-columns=300', '-m', '50', pattern, target];
    if (glob) args.unshift('--glob', glob);
    try {
      const { stdout } = await run('rg', args, { cwd: ctx.cwd, maxBuffer: 10_000_000, signal: ctx.signal });
      const lines = stdout
        .trim()
        .split('\n')
        .map((l) => (l.startsWith(ctx.cwd) ? l.slice(ctx.cwd.length + 1) : l));
      return { output: truncate(lines.slice(0, 200).join('\n'), 15000), summary: `${lines.length} matches` };
    } catch (e) {
      const err = e as { code?: number | string; stderr?: string };
      if (err.code === 1) return { output: 'No matches.', summary: 'no matches' };
      if (err.code === 'ENOENT') return grepFallback(pattern, target, ctx.cwd);
      return { output: err.stderr || String(e), isError: true };
    }
  },
});

async function grepFallback(pattern: string, target: string, cwd: string) {
  const re = new RegExp(pattern);
  const hits: string[] = [];
  async function walk(p: string) {
    if (hits.length >= 200) return;
    const s = await stat(p).catch(() => undefined);
    if (!s) return;
    if (s.isDirectory()) {
      for (const e of await readdir(p)) if (!IGNORED.has(e)) await walk(join(p, e));
    } else if (s.size < 2_000_000) {
      const text = await readFile(p, 'utf8').catch(() => '');
      text
        .split('\n')
        .forEach(
          (l, i) => re.test(l) && hits.length < 200 && hits.push(`${relative(cwd, p)}:${i + 1}:${l.slice(0, 300)}`),
        );
    }
  }
  await walk(target);
  return { output: hits.join('\n') || 'No matches.', summary: `${hits.length} matches` };
}
