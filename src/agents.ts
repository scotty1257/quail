import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { AGENTS_DIR } from './config';
import { defineTool, type ToolDef } from './tools/registry';

/**
 * Subagents run a task in a fresh, separate context and report back a short summary.
 * With a 16k window, a codebase search can fill the main conversation in a few calls;
 * handing it to a subagent keeps only the conclusion.
 *
 * Custom agents are Markdown files in ~/.config/quail/agents/ or .quail/agents/:
 *
 *   ---
 *   description: Reviews a diff for bugs
 *   tools: read_file, grep, run_command
 *   model: qwen3.8:27b-mlx
 *   think: true
 *   ---
 *   You are a careful code reviewer. …
 */
export interface AgentDef {
  name: string;
  description: string;
  /** Tool names it may use (task and exit_plan are never available to subagents). */
  tools: string[];
  model?: string;
  think?: boolean;
  prompt: string;
  source: 'builtin' | 'user' | 'project';
}

export const READ_ONLY_TOOLS = [
  'read_file',
  'list_dir',
  'grep',
  'code_nav',
  'api_docs',
  'web_search',
  'fetch_url',
  'calculate',
];

export const BUILTIN_AGENTS: AgentDef[] = [
  {
    name: 'explore',
    description: 'Searches and reads the codebase to answer a question (where is X, how does Y work). Read-only.',
    tools: READ_ONLY_TOOLS,
    source: 'builtin',
    prompt: `You are a code exploration agent. Find the answer to the task by searching (grep, list_dir) and reading files (read_file). Don't change anything.
Work fast: search first, read only the relevant parts, stop as soon as you know the answer.
Your final message is all the main agent will see, so make it self-contained:
- the direct answer first
- the relevant locations as path:line with one line on what is there
- nothing about how you searched. Keep it under 300 words.`,
  },
  {
    name: 'general',
    description:
      'Does a self-contained multi-step job (research, a focused change, running and fixing tests) and reports what it did.',
    tools: [...READ_ONLY_TOOLS, 'edit_file', 'write_file', 'run_command', 'jobs', 'plan'],
    source: 'builtin',
    prompt: `You are a focused agent doing one self-contained job for the main agent. Use the tools to do the task completely, verify it when you can, then stop.
Your final message is all the main agent will see: say what you found or changed (files as path:line), whether it worked, and anything left undone. Keep it under 300 words.`,
  },
];

function parseAgent(file: string, source: AgentDef['source']): AgentDef | undefined {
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
  const prompt = text.trim();
  if (!prompt) return;
  const tools = meta.tools
    ? meta.tools
        .replace(/^\[|\]$/g, '')
        .split(',')
        .map((t) => t.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean)
    : READ_ONLY_TOOLS;
  return {
    name: basename(file, '.md')
      .toLowerCase()
      .replace(/[^a-z0-9-_]/g, '-'),
    description: meta.description || prompt.split('\n')[0].slice(0, 80),
    tools,
    model: meta.model || undefined,
    think: meta.think ? meta.think === 'true' : undefined,
    prompt,
    source,
  };
}

export function loadAgents(cwd: string): AgentDef[] {
  const out = new Map(BUILTIN_AGENTS.map((a) => [a.name, a]));
  for (const [dir, source] of [
    [AGENTS_DIR, 'user'],
    [join(cwd, '.quail', 'agents'), 'project'],
  ] as const) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const a = parseAgent(join(dir, f), source);
      if (a) out.set(a.name, a);
    }
  }
  return [...out.values()];
}

/**
 * The `task` tool. When subagents run on a different (smaller) model than the main one, the description says so,
 * so the main model hands them narrow, concrete jobs and checks what comes back instead of delegating whole features.
 */
export function taskTool(agents: AgentDef[], worker?: { model: string; main: string }): ToolDef {
  const names = agents.map((a) => a.name);
  const small =
    worker?.model && worker.model !== worker.main
      ? ` Subagents run on ${shortModel(worker.model)}, a smaller, faster model than you: you are the planner, they are the workers. Give each one a narrow, concrete job (exact files or symbols, what to look for or change, what to report), split bigger jobs into several tasks, and check their reports before relying on them. Do the hard reasoning and the final edits yourself.`
      : '';
  return defineTool({
    name: 'task',
    description: `Hand a self-contained job to a subagent that works in its own fresh context and reports back a summary. Use it for broad searches ("find where X is handled") and side jobs, so your own context stays small. Agents: ${agents
      .map((a) => `${a.name} — ${a.description}`)
      .join(' | ')}.${small}`,
    schema: z.object({
      task: z
        .string()
        .describe(
          'What the agent should do or find out. Include every detail it needs; it cannot see this conversation.',
        ),
      agent: z
        .string()
        .optional()
        .describe(`Which agent (default explore): ${names.join(', ')}`),
    }),
    risk: 'safe',
    label: (a) => `${a.agent ?? 'explore'}: ${a.task.replace(/\s+/g, ' ').slice(0, 80)}`,
    async run({ task, agent = 'explore' }, ctx) {
      if (!ctx.spawnAgent) return { output: 'Subagents are not available here.', isError: true };
      const name = agent.toLowerCase();
      if (!names.includes(name))
        return {
          output: `Unknown agent "${agent}". Available: ${names.join(', ')}.`,
          isError: true,
          summary: 'unknown agent',
        };
      return ctx.spawnAgent(name, task, ctx.signal, (t) => ctx.progress?.(t));
    },
  });
}

/** "hf.co/org/lfm2.5-2.6b-…:Q4_K_M" → "lfm2.5-2.6b-…": enough to recognise it. */
export function shortModel(m: string): string {
  const base = m
    .split('/')
    .pop()!
    .replace(/:(latest|Q\w+)$/i, '');
  return base.length > 32 ? base.slice(0, 31) + '…' : base;
}
