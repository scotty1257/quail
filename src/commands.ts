import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { COMMANDS_DIR } from './config';

/**
 * Custom slash commands: Markdown prompt templates in ~/.config/quail/commands/*.md
 * or <project>/.quail/commands/*.md (project wins). Optional frontmatter:
 *
 *   ---
 *   description: Review the staged diff
 *   model: qwen3.8:27b-mlx
 *   think: true
 *   ---
 *   Review this diff for bugs: !`git diff --cached`
 *   Focus on: $ARGUMENTS
 *
 * $ARGUMENTS is replaced with whatever follows the command; !`cmd` is replaced with the
 * command's output (run in the project directory) when the command is used.
 */
export interface CustomCommand {
  name: string;
  description: string;
  body: string;
  model?: string;
  think?: boolean;
  source: 'user' | 'project';
}

function parse(file: string, source: CustomCommand['source']): CustomCommand | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const meta: Record<string, string> = {};
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    for (const line of fm[1].split('\n')) {
      const m = line.match(/^(\w+):\s*(.*)$/);
      if (m) meta[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
    }
    text = text.slice(fm[0].length);
  }
  const name =
    '/' +
    basename(file, '.md')
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '-');
  const body = text.trim();
  if (!body) return;
  return {
    name,
    description: meta.description || body.split('\n')[0].slice(0, 60),
    body,
    model: meta.model || undefined,
    think: meta.think ? meta.think === 'true' : undefined,
    source,
  };
}

export function loadCommands(cwd: string): CustomCommand[] {
  const out = new Map<string, CustomCommand>();
  for (const [dir, source] of [
    [COMMANDS_DIR, 'user'],
    [join(cwd, '.quail', 'commands'), 'project'],
  ] as const) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const c = parse(join(dir, f), source);
      if (c) out.set(c.name, c);
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function expandCommand(c: CustomCommand, args: string, cwd: string): Promise<string> {
  let body = c.body.includes('$ARGUMENTS')
    ? c.body.replaceAll('$ARGUMENTS', args)
    : args
      ? `${c.body}\n\n${args}`
      : c.body;
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const matches = [...body.matchAll(/!`([^`]+)`/g)];
  for (const m of matches) {
    let out: string;
    try {
      const r = await run(process.env.SHELL || '/bin/bash', ['-c', m[1]], {
        cwd,
        timeout: 30000,
        maxBuffer: 5_000_000,
      });
      out = (r.stdout + r.stderr).trim();
    } catch (e) {
      out = `(command failed: ${(e as Error).message.split('\n')[0]})`;
    }
    body = body.replace(m[0], `\n\`\`\`\n${out.slice(0, 20000)}\n\`\`\`\n`);
  }
  return body;
}
