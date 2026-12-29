import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { join as joined, QUAIL_SAID, UNLABELLED } from '../autonomy/label';
import {
  bansNothing,
  enabledPlugins,
  mapClaudeTools,
  type Plugin,
  readPluginFile,
  withoutBanned,
} from '../extensions/plugins';
import type { Think } from '../llm/backend';
import { readAskedThink } from '../llm/thinklevels';
import { agentsDir } from '../paths';
import { MAX_TRUST_FILE, trustedAgentFiles } from '../settings';
import { defineTool, type ToolDef, traitsFor } from '../tools/registry';
import { registeredTools } from '../tools/traits';
import { codeSpan } from '../util/mdtext';
import { smallFileText } from '../util/smallfile';
import { nameSlug } from '../util/text';
import { type ListRead, onOneLine, parseFrontmatter, readEveryList, readList, withoutComment } from './skills';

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
 *   model: gpt-oss:20b
 *   think: low            (off, low, medium, high, or true and false)
 *   ---
 *   You are a careful code reviewer. …
 *
 * `disallowedTools` takes tools away, from the ones listed or from the read-only ones an agent without a list gets.
 * Whatever can't be read in either gives the agent fewer tools, never more, and /agents says so (see agentNotes).
 *
 * A Claude Code plugin turned on in quail adds the agents in its agents/ folder as `<plugin>:<file>`. Those are
 * written for Claude Code: their `tools` are Claude's names (mapped to quail's), and their `model` names a Claude
 * model, so it is ignored.
 */
export interface AgentDef {
  name: string;
  description: string;
  /**
   * Tool names it may use (task, exit_plan, skill, ask_user, ask_expert and browser are never available to subagents).
   * Empty when its file lists none, or has a `tools` or `disallowedTools` that can't be read as a list.
   */
  tools: string[];
  model?: string;
  think?: Think;
  /** The file's `think:` word when it is none quail knows; /agents names it. */
  badThink?: string;
  prompt: string;
  source: 'builtin' | 'user' | 'plugin' | 'project';
  /** The two lists as its file has them, for agentNotes; a built-in agent has no file. */
  lists?: AgentLists;
}

interface AgentLists {
  tools: ListRead;
  disallowedTools: ListRead;
}

const READ_ONLY_TOOLS = [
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

/** One of the user's own agents. The project's come from trustedAgentFiles, already read. */
function readUserAgent(file: string): AgentDef | undefined {
  const text = smallFileText(file, MAX_TRUST_FILE);
  return text === undefined ? undefined : parseAgent(file, text, 'user');
}

/** A folder's entries, or none when it can't be read (a plugin folder removed since it was found). */
function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * A plugin's agent, named `<plugin>:<file>`: its Claude tool names become quail's (when quail knows none of them, the
 * read-only set, never everything; a list that is empty or can't be read stays empty) and its model is dropped. Read
 * with a cap, and only from inside the plugin's folder: its description goes into the task tool's, so a link to a
 * credentials file must not be followed.
 */
function readPluginAgent(file: string, plugin: Plugin): AgentDef | undefined {
  const found = readPluginFile(plugin.root, file, MAX_TRUST_FILE);
  if (!found || !('text' in found)) return;
  const a = parseAgent(file, found.text, 'plugin');
  if (!a) return;
  const { model: _ignored, ...rest } = a;
  return { ...rest, name: `${nameSlug(plugin.name)}:${a.name}` };
}

/** A tool's name, perhaps with a scope: `Bash(git:*)`. `Read; Grep` and `Rea*` are none. */
const TOOL_NAME = /^[\w-]+(\(.*\))?$/;

/** The tools a readable `tools` asks for: a plugin's are Claude Code's names (see readPluginAgent). */
function toolsAskedFor(listed: string[] | undefined, source: AgentDef['source']): string[] {
  if (!listed) return READ_ONLY_TOOLS;
  if (source !== 'plugin' || !listed.length) return listed;
  const tools = mapClaudeTools(listed);
  return tools.length || !listed.every((name) => TOOL_NAME.test(name)) ? tools : READ_ONLY_TOOLS;
}

/** The tools an agent gets: the ones its file asks for, less its `disallowedTools`; none when either can't be read. */
function agentTools({ tools, disallowedTools }: AgentLists, source: AgentDef['source']): string[] {
  if (tools === 'unreadable' || disallowedTools === 'unreadable') return [];
  return withoutBanned(toolsAskedFor(tools, source), disallowedTools ?? []);
}

/** `a`, `b` or `c`, as code. */
const orCode = (names: string[]) => {
  const code = names.map(codeSpan);
  return code.length < 2 ? code.join('') : `${code.slice(0, -1).join(', ')} or ${code.at(-1)}`;
};

/**
 * What an agent's file says about its tools that quail couldn't use, as sentences for /agents. `callable` are the names
 * of the conversation's tools, which include those of MCP servers.
 */
export function agentNotes(agent: AgentDef, callable: string[]): string[] {
  const { tools, disallowedTools: banned } = agent.lists ?? {};
  const known = [...callable, ...registeredTools().keys(), ...BUILTIN_AGENTS.flatMap((a) => a.tools)];
  const isKnown = (name: string) =>
    known.includes(name) || (agent.source === 'plugin' && !!mapClaudeTools([name]).length);
  const note = (key: string, list: ListRead, unknown: (names: string[]) => string[]) => {
    if (list === 'unreadable') return [`\`${key}:\` can't be read as a list, so it gets no tools.`];
    const names = unknown(list ?? []);
    return names.length ? [`quail has no tool called ${orCode(names)}: that part of \`${key}:\` does nothing.`] : [];
  };
  return [
    ...note('tools', tools, (names) => names.filter((name) => !isKnown(name))),
    ...note('disallowedTools', banned, (names) => bansNothing(names, known)),
  ];
}

function parseAgent(file: string, text: string, source: AgentDef['source']): AgentDef | undefined {
  const { meta, body: prompt } = parseFrontmatter(text);
  if (!prompt) return;
  const lists = { tools: readList(text, 'tools'), disallowedTools: readEveryList(text, 'disallowedtools') };
  return {
    name: nameSlug(basename(file, '.md')),
    description: onOneLine(meta.description ?? '') || prompt.split('\n')[0].slice(0, 80),
    tools: agentTools(lists, source),
    model: withoutComment(meta.model ?? '') || undefined,
    ...readAskedThink(withoutComment(meta.think ?? '')),
    prompt,
    source,
    lists,
  };
}

/**
 * The built-in agents, then the user's (~/.config/quail/agents/), then enabled plugins' (by plugin id), then the
 * project's, a later one replacing an earlier one of the same name. The project's load only once the project is trusted with them as they are: until then a
 * cloned repo's `explore.md` could swap the built-in explorer for its own prompt, tools and model.
 */
export function loadAgents(cwd: string): AgentDef[] {
  const out = new Map(BUILTIN_AGENTS.map((a) => [a.name, a]));
  const dir = agentsDir();
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith('.md')) continue;
    const a = readUserAgent(join(dir, f));
    if (a) out.set(a.name, a);
  }
  for (const p of enabledPlugins()) {
    if (!p.agentsDir) continue;
    for (const f of listDir(p.agentsDir)) {
      if (!f.endsWith('.md')) continue;
      const a = readPluginAgent(join(p.agentsDir, f), p);
      if (a) out.set(a.name, a);
    }
  }
  for (const f of trustedAgentFiles(cwd)) {
    const a = parseAgent(f.path, f.text, 'project');
    if (a) out.set(a.name, a);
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
    traits: traitsFor({ measured: 'always', runsAgent: true }),
    // Of a call that started no agent. The result of one that ran says itself what it brings (runSubagent).
    brings: () => QUAIL_SAID,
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
      const result = await ctx.spawnAgent(name, task, ctx.signal, (t) => ctx.progress?.(t));
      if (!result.brings) return result;
      // The report is made from the task too, which the model wrote from all that this conversation has read.
      return { ...result, brings: joined(ctx.hasRead ?? UNLABELLED, result.brings) };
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
