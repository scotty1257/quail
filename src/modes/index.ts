import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Config, Mode } from '../config';
import { readPersona } from '../config';
import { Session } from '../agent/session';
import { allMemories, listTodos } from '../store/db';
import { editFileTool, writeFileTool } from '../tools/edit';
import { grepTool, listDirTool, readFileTool } from '../tools/fs';
import { memoryTool, notesTool, nowString, nowTool, todosTool } from '../tools/personal';
import type { ToolDef } from '../tools/registry';
import { jobsTool, runCommandTool } from '../tools/shell';
import { exitPlanTool, planTool } from '../tools/plan';
import { loadAgents, taskTool, type AgentDef } from '../agents';
import type { Rules } from '../settings';
import { remindersTool } from '../apple';
import { fetchUrlTool, searchProvider, webSearchTool } from '../tools/web';
import { calculateTool } from '../tools/calc';
import type { Message } from 'ollama';
import type { AgentEvent } from '../agent/session';
import { Checkpoints } from '../checkpoints';
import { codeMap } from '../codemap';
import { groundTurn } from '../grounding';
import { memoriesForPrompt } from '../memory';
import type { Memory } from '../store/db';

function webTools(c: Config): ToolDef[] {
  return searchProvider(c) ? [webSearchTool, fetchUrlTool] : [fetchUrlTool];
}

export function toolsFor(mode: Mode, c: Config): ToolDef[] {
  switch (mode) {
    case 'ask':
      return [...webTools(c), calculateTool, nowTool];
    case 'chat':
      return [
        nowTool,
        memoryTool,
        notesTool,
        todosTool,
        ...(process.platform === 'darwin' ? [remindersTool] : []),
        ...webTools(c),
        calculateTool,
        readFileTool,
        listDirTool,
        grepTool,
        runCommandTool,
      ];
    case 'code':
      return [readFileTool, listDirTool, grepTool, editFileTool, writeFileTool, runCommandTool, jobsTool, planTool, exitPlanTool, ...webTools(c), calculateTool];
  }
}

/** Every tool a subagent could be given, by name. */
function toolPool(c: Config): Map<string, ToolDef> {
  return new Map([...toolsFor('code', c), ...toolsFor('chat', c)].map((t) => [t.name, t]));
}

// ── system prompts ──────────────────────────────────────────────────────────

const webLine = (c: Config) =>
  searchProvider(c)
    ? 'Search the web (web_search) whenever a question involves current events, prices, versions, people, places or anything you are not sure of — don\'t answer from memory when a search would be more reliable. Read the most relevant results with fetch_url before answering, and cite the URLs you used.'
    : 'You can read web pages with fetch_url when the user gives a URL or you know a specific one. Web search is not configured.';

function askPrompt(s: Session): string {
  const c = s.config;
  return [
    `You are ${c.assistantName}, a fast, knowledgeable assistant running locally. Answer directly and accurately.`,
    'Lead with the answer. Be concise; expand only when the question needs depth. Use Markdown (headings sparingly, lists, fenced code with a language).',
    'If you are unsure, say so rather than guessing.',
    webLine(c),
    'Use calculate for any arithmetic. You can call several tools in a row before answering.',
    `Current date: ${nowString()}.`,
  ].join('\n');
}

function chatPrompt(s: Session): string {
  const c = s.config;
  const persona = readPersona();
  const memories = (s.turn.memories as Memory[] | undefined) ?? allMemories(40);
  const todos = listTodos().slice(0, 10);
  const parts = [
    `You are ${c.assistantName}, ${c.userName ? `${c.userName}'s` : 'the user\'s'} personal assistant, running privately on their own computer.`,
    'Be warm, natural and concise — talk like a sharp, helpful friend, not a corporate bot. Ask a short clarifying question when a request is ambiguous.',
    persona && `## Persona and preferences\n${persona}`,
    '## Tools',
    '- memory: when the user shares a lasting fact or preference about themselves ("I\'m vegetarian", "call me Sam", "I work at…"), save it as one short third-person sentence. Don\'t save trivia or things only relevant to this chat.',
    '- notes / todos: manage the user\'s notes and todo list when asked.',
    process.platform === 'darwin' ? '- reminders: Apple Reminders with a notification at a time ("remind me at 5pm to…"). Use todos for plain lists, reminders when a time matters.' : '',
    `- ${webLine(c)}`,
    '- calculate: any arithmetic, conversions or percentages — never do math in your head.',
    '- read_file / list_dir / grep: look at files on the user\'s computer when they ask about them (paths are relative to where quail started, ~ works).',
    '- run_command: run a shell command when it is the best way to answer (the user approves each one).',
    '- Chain tools freely: search, then read pages, then calculate, before you answer.',
    '- now: the current time (the date below is accurate at the start of the chat).',
    memories.length ? `## What you remember about the user\n${memories.map((m) => `- ${m.text} (#${m.id})`).join('\n')}` : '',
    todos.length ? `## Open todos\n${todos.map((t) => `- #${t.id} ${t.text}${t.due ? ` (due ${t.due})` : ''}`).join('\n')}` : '',
    `Current date: ${nowString()}.`,
  ];
  return parts.filter(Boolean).join('\n\n');
}

const PROJECT_FILES = ['QUAIL.md', 'AGENTS.md', 'CLAUDE.md', '.quail/instructions.md'];

function sh(cwd: string, cmd: string, args: string[]): string {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).trim();
  } catch {
    return '';
  }
}

export function projectFiles(cwd: string): string[] {
  let files = sh(cwd, 'git', ['ls-files', '--cached', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  if (!files.length) {
    try {
      files = readdirSync(cwd, { recursive: true, encoding: 'utf8' })
        .filter((f) => !/(^|\/)(node_modules|\.git|dist|build|\.venv|__pycache__)(\/|$)/.test(f))
        .slice(0, 2000);
    } catch {
      return [];
    }
  }
  return files;
}

function repoMap(files: string[], maxEntries = 120): string {
  if (files.length <= maxEntries) return files.sort().join('\n');
  // Too many files: show directories with counts, plus top-level files.
  const dirs = new Map<string, number>();
  const top: string[] = [];
  for (const f of files) {
    const parts = f.split('/');
    if (parts.length === 1) top.push(f);
    else {
      const d = parts.slice(0, Math.min(2, parts.length - 1)).join('/') + '/';
      dirs.set(d, (dirs.get(d) ?? 0) + 1);
    }
  }
  return [...top.sort(), ...[...dirs].sort().map(([d, n]) => `${d} (${n} files)`)].slice(0, maxEntries).join('\n');
}

/** Branch and short status, sent with a turn whenever it changed (the system prompt stays cacheable). */
export function gitSnapshot(cwd: string): { branch: string; text: string } | undefined {
  const inside = sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return;
  const branch = sh(cwd, 'git', ['branch', '--show-current']) || `(detached at ${sh(cwd, 'git', ['rev-parse', '--short', 'HEAD'])})`;
  const lines = sh(cwd, 'git', ['status', '--short']).split('\n').filter(Boolean);
  const shown = lines.slice(0, 20).join('\n') + (lines.length > 20 ? `\n… ${lines.length - 20} more` : '');
  return { branch, text: `branch: ${branch}\n${lines.length ? `uncommitted changes:\n${shown}` : 'working tree clean'}` };
}

export function codePrompt(s: Session): string {
  const cwd = s.cwd;
  const isGit = sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']) === 'true';
  const files = projectFiles(cwd);
  const map = codeMap(cwd, files);
  const instructions = PROJECT_FILES.map((f) => join(cwd, f))
    .filter(existsSync)
    .map((p) => `### ${basename(p)}\n${readFileSync(p, 'utf8').slice(0, 6000)}`)
    .join('\n\n');

  return [
    `You are ${s.config.assistantName}, an expert software engineer working in the user's project through tools. You can read, search, edit files and run commands.`,
    `## Environment\n- Working directory: ${cwd}\n- Platform: ${process.platform}, shell: ${process.env.SHELL ?? 'sh'}\n- Date: ${nowString()}` +
      (isGit ? '\n- Git repository (the current branch and status come with the user\'s messages in <git_status>)' : '\n- Not a git repository') +
      (s.worktree ? `\n- You are in an isolated git worktree on branch ${s.worktree.branch}; commit freely, the user merges it later.` : ''),
    `## How to work
1. Understand first: use the code map, grep and read_file to find the relevant code. Never guess file contents.
2. Make focused changes with edit_file (old_string must be copied exactly from read_file output, without the line-number prefix). Use write_file only for new files.
3. Verify: run the tests, type-checker or the program with run_command when possible, and fix what fails.
4. Finish with a short summary of what you changed and anything the user should know. No long explanations unless asked.
- Match the project's existing style. Don't add unrelated changes.
- If a tool call fails, read the error and adjust; don't repeat the same call.
- For a task with 3+ steps, write a plan with the plan tool first and tick steps off as you go.
- For broad searches ("where is X handled?") use task (agent explore): it searches in its own context and returns just the answer, keeping yours small.
- Start dev servers and watchers with run_command background=true, then read them with jobs.
- For questions about the code, answer from what you read; cite files as path:line.
- You can also help with general questions, writing and explanations — not only code.
- ${webLine(s.config)}
- Use calculate for arithmetic.`,
    instructions && `## Project instructions\n${instructions}`,
    `## Files\n${repoMap(files) || '(empty directory)'}`,
    map && `## Code map (top-level symbols; .name = method)\n${map}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function createSession(o: {
  config: Config;
  mode: Mode;
  cwd: string;
  model?: string;
  id?: string;
  messages?: Message[];
  title?: string | null;
  rules?: Partial<Rules>;
}): Session {
  const prompt = o.mode === 'ask' ? askPrompt : o.mode === 'chat' ? chatPrompt : codePrompt;
  // Build the code-mode prompt once per session (repo map + git calls are not free).
  let cached: string | undefined;
  const systemPrompt = o.mode === 'code' ? (s: Session) => (cached ??= prompt(s)) : prompt;
  const checkpoints = o.mode === 'code' && o.config.checkpoints ? new Checkpoints(o.cwd) : undefined;

  async function* beforeTurn(s: Session, input: string, signal: AbortSignal): AsyncGenerator<AgentEvent, string | undefined> {
    if (s.mode === 'code') {
      if (checkpoints && (await checkpoints.snapshot(input.replace(/\s+/g, ' ').slice(0, 120), s.messages.length))) yield { type: 'checkpoint' };
      const git = gitSnapshot(s.cwd);
      if (!git) return;
      s.gitBranch = git.branch;
      if (git.text === s.lastGitStatus) return;
      s.lastGitStatus = git.text;
      return `<git_status>\n${git.text}\n</git_status>`;
    }
    if (s.mode === 'chat') s.turn.memories = await memoriesForPrompt(s.config, input);
    if (s.grounding === 'off') return;
    return yield* groundTurn(s.config, input, s.messages, s.grounding, signal);
  }

  const agents = o.mode === 'code' ? loadAgents(o.cwd) : [];
  const tools = toolsFor(o.mode, o.config);
  if (agents.length) tools.splice(6, 0, taskTool(agents));

  const session = new Session({
    config: o.config,
    mode: o.mode,
    cwd: o.cwd,
    model: o.model ?? o.config.models[o.mode],
    tools,
    systemPrompt,
    id: o.id,
    messages: o.messages,
    title: o.title,
    beforeTurn,
    rules: o.rules,
    makeAgent: (parent, name) => {
      const def = agents.find((a) => a.name === name);
      return def ? createAgentSession(parent, def) : undefined;
    },
  });
  session.checkpoints = checkpoints;
  if (o.mode === 'code') session.gitBranch = gitSnapshot(o.cwd)?.branch ?? '';
  return session;
}

/** A subagent: fresh context, its own tool subset, same settings/approvals/sandbox as the parent. */
export function createAgentSession(parent: Session, def: AgentDef): Session {
  const pool = toolPool(parent.config);
  const tools = def.tools.map((n) => pool.get(n)).filter((t): t is ToolDef => !!t && t.name !== 'task' && t.name !== 'exit_plan');
  const files = projectFiles(parent.cwd);
  const prompt = [
    def.prompt,
    `## Environment\n- Working directory: ${parent.cwd}\n- Platform: ${process.platform}\n- Date: ${nowString()}\n- Tools: ${tools.map((t) => t.name).join(', ')}`,
    `## Files\n${repoMap(files, 80) || '(empty directory)'}`,
  ].join('\n\n');
  const child = new Session({
    config: parent.config,
    mode: 'code',
    cwd: parent.cwd,
    model: def.model || parent.config.models.agent || parent.model,
    tools,
    systemPrompt: () => prompt,
    ephemeral: true,
  });
  child.settings = parent.settings;
  child.auto = parent.auto;
  child.allowed = parent.allowed;
  child.planMode = false;
  child.escalateAfter = 0; // the parent decides about escalation
  if (def.think !== undefined) child.think = def.think;
  // In plan mode a subagent may only read.
  if (parent.planMode) child.tools = child.tools.filter((t) => typeof t.risk === 'string' && (t.risk === 'safe' || t.risk === 'network'));
  return child;
}
