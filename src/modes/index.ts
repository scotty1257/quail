import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Message } from 'ollama';
import type { AgentEvent } from '../agent/session';
import { Session } from '../agent/session';
import { type AgentDef, loadAgents, taskTool } from '../agents';
import { apiIndex, hasApiDocs } from '../apidocs';
import { relatedDocs } from '../apidocs/lookup';
import { remindersTool } from '../apple';
import { Checkpoints } from '../checkpoints';
import { nowString, todayString } from '../clock';
import type { Config, Mode } from '../config';
import { readPersona } from '../config';
import { mcpTools } from '../mcp';
import { projectFiles, sh } from '../project';
import { prepareRepoIndex, repoIndexSettled, repoMapText } from '../repomap';
import { decide, type Rules } from '../settings';
import { allMemories, listTodos } from '../store/db';
import { calculateTool } from '../tools/calc';
import { apiDocsTool, codeNavTool } from '../tools/code';
import { editFileTool, writeFileTool } from '../tools/edit';
import { grepTool, listDirTool, readFileTool } from '../tools/fs';
import { locationTools } from '../tools/location';
import { memoryTool, notesTool, nowTool, todosTool } from '../tools/personal';
import { exitPlanTool, planTool } from '../tools/plan';
import type { ToolDef } from '../tools/registry';
import { jobsTool, runCommandTool } from '../tools/shell';
import { fetchUrlTool, searchProvider, webSearchTool } from '../tools/web';

export { projectFiles };

import { groundTurn } from '../grounding';
import { memoriesForPrompt } from '../memory';
import type { Memory } from '../store/db';

const extra = (t: ToolDef): ToolDef => ({ ...t, tier: 'extra' });

function webTools(c: Config): ToolDef[] {
  return searchProvider(c) ? [webSearchTool, fetchUrlTool] : [fetchUrlTool];
}

export function toolsFor(mode: Mode, c: Config): ToolDef[] {
  switch (mode) {
    case 'ask':
      return [...webTools(c), calculateTool, nowTool, ...locationTools];
    case 'chat':
      return [
        ...mcpTools(),
        nowTool,
        memoryTool,
        notesTool,
        todosTool,
        ...(process.platform === 'darwin' ? [remindersTool] : []),
        ...webTools(c),
        ...locationTools,
        calculateTool,
        readFileTool,
        listDirTool,
        grepTool,
        runCommandTool,
      ];
    case 'code':
      // The long tail is reached through tool_search / call_tool when tools.surface = "core".
      return [
        readFileTool,
        listDirTool,
        grepTool,
        codeNavTool,
        editFileTool,
        writeFileTool,
        runCommandTool,
        planTool,
        exitPlanTool,
        ...[jobsTool, ...webTools(c), calculateTool].map(extra),
        ...mcpTools(),
      ];
  }
}

// ── system prompts ──────────────────────────────────────────────────────────

const webLine = (c: Config) =>
  searchProvider(c)
    ? "Search the web (web_search) whenever a question involves current events, prices, versions, people, places or anything you are not sure of — don't answer from memory when a search would be more reliable. Read the most relevant results with fetch_url before answering, and cite the URLs you used."
    : 'You can read web pages with fetch_url when the user gives a URL or you know a specific one. Web search is not configured.';

function askPrompt(s: Session): string {
  const c = s.config;
  return [
    `You are ${c.assistantName}, a fast, knowledgeable assistant running locally. Answer directly and accurately.`,
    'Lead with the answer. Be concise; expand only when the question needs depth. Use Markdown (headings sparingly, lists, fenced code with a language).',
    'If you are unsure, say so rather than guessing.',
    webLine(c),
    'Use calculate for any arithmetic. You can call several tools in a row before answering.',
    "For anything about where the user is or is going (nearby places, directions, travel time, weather, local time) use location, places, route and weather — don't guess.",
    `Today is ${todayString()}. The exact time comes with each message in <context>.`,
  ].join('\n');
}

function chatPrompt(s: Session): string {
  const c = s.config;
  const persona = readPersona();
  const parts = [
    `You are ${c.assistantName}, ${c.userName ? `${c.userName}'s` : "the user's"} personal assistant, running privately on their own computer.`,
    'Be warm, natural and concise — talk like a sharp, helpful friend, not a corporate bot. Ask a short clarifying question when a request is ambiguous.',
    persona && `## Persona and preferences\n${persona}`,
    '## Tools',
    '- memory: when the user shares a lasting fact or preference about themselves or the people, pets and places in their life ("I\'m vegetarian", "call me Sam", "I work at…", "my partner is a nurse", "our dog is called Pip"), save it right away as one short third-person sentence — also when it is mentioned in passing ("by the way…"). Don\'t save trivia or things only relevant to this chat.',
    "- notes / todos: manage the user's notes and todo list when asked.",
    process.platform === 'darwin'
      ? '- reminders: Apple Reminders with a notification at a time ("remind me at 5pm to…"). Use todos for plain lists, reminders when a time matters.'
      : '',
    `- ${webLine(c)}`,
    "- location, places, route, weather: anything about where the user is or is going — where they are, what's nearby (food, coffee, pharmacies, parks, chargers…), how far and how long to get somewhere, directions, the weather and local time. Call location first when the answer depends on where they are; say when the location is only approximate (from the IP address).",
    '- calculate: any arithmetic, conversions or percentages — never do math in your head.',
    "- read_file / list_dir / grep: look at files on the user's computer when they ask about them (paths are relative to where quail started, ~ works).",
    '- run_command: run a shell command when it is the best way to answer (the user approves each one).',
    '- Chain tools freely: search, then read pages, then calculate, before you answer.',
    '- now: the current time.',
    "Each message from the user starts with a <context> block: the current time, what you remember about them that is relevant, and their open todos. Use it naturally; don't recite it.",
    `Today is ${todayString()}.`,
  ];
  return parts.filter(Boolean).join('\n\n');
}

const PROJECT_FILES = ['QUAIL.md', 'AGENTS.md', 'CLAUDE.md', '.quail/instructions.md'];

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

/** Per-turn facts for chat mode. They ride on the user's message so the system prompt stays byte-stable (cacheable). */
function chatContext(s: Session): string {
  const memories = (s.turn.memories as Memory[] | undefined) ?? allMemories(40);
  const todos = listTodos().slice(0, 10);
  return [
    '<context>',
    `Current time: ${nowString()}`,
    memories.length
      ? `What you remember about the user:\n${memories.map((m) => `- ${m.text} (#${m.id})`).join('\n')}`
      : '',
    todos.length
      ? `Open todos:\n${todos.map((t) => `- #${t.id} ${t.text}${t.due ? ` (due ${t.due})` : ''}`).join('\n')}`
      : '',
    '</context>',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Branch and short status, sent with a turn whenever it changed (the system prompt stays cacheable). */
export function gitSnapshot(cwd: string): { branch: string; text: string } | undefined {
  const inside = sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']);
  if (inside !== 'true') return;
  const branch =
    sh(cwd, 'git', ['branch', '--show-current']) || `(detached at ${sh(cwd, 'git', ['rev-parse', '--short', 'HEAD'])})`;
  const lines = sh(cwd, 'git', ['status', '--short']).split('\n').filter(Boolean);
  const shown = lines.slice(0, 20).join('\n') + (lines.length > 20 ? `\n… ${lines.length - 20} more` : '');
  return {
    branch,
    text: `branch: ${branch}\n${lines.length ? `uncommitted changes:\n${shown}` : 'working tree clean'}`,
  };
}

/**
 * Whether a deny rule keeps a file out of the system prompt's file list and repo map. Ask rules don't count: nobody
 * can be asked while the prompt is built, and read_file asks when the model opens one. Rules are fixed for the
 * session, so the prompt stays byte-identical across turns.
 */
const deniedInPrompt = (rules: Rules, cwd: string) =>
  rules.deny.length ? (file: string) => decide(rules, 'read_file', { path: file }, cwd) === 'deny' : undefined;

/** Code mode's working rules, the same for every project so they stay in the shared prompt prefix. */
function howToWork(docs: boolean, web: string): string {
  return [
    '## How to work',
    '1. Understand first: use the repo map, code_nav, grep and read_file to find the relevant code. Never guess file contents.',
    "   - code_nav gives exact answers from the language server: definition (where something is defined, with its code), references (every caller), hover (the real type/signature), diagnostics (compiler errors in a file), outline (a file's symbols). Prefer it to grep for code symbols.",
    ...(docs
      ? [
          "   - api_docs has the exact reference for this project's libraries. Look up every library type/method you are not certain of before using it — never guess a signature, parameter order or enum value. Docs for API names in the user's message come in <api_reference>.",
        ]
      : []),
    '2. Make focused changes with edit_file: old_string copied exactly from read_file output (without the line-number prefix), new_string with the complete replacement. Change only the lines that need changing; several changes to one file go in one call with edits: [...]. Never rewrite an existing file with write_file, and never write placeholders like "// ... existing code ...". Use write_file only for new files.',
    "3. Verify: compiler errors in an edited file are reported right after the edit, and the project's build runs automatically before you finish — fix everything reported. Run the tests with run_command when they exist.",
    '4. Finish with a short summary of what you changed and anything the user should know. No long explanations unless asked.',
    "- Match the project's existing style. Don't add unrelated changes.",
    "- If a tool call fails, read the error and adjust; don't repeat the same call.",
    '- For a task with 3+ steps, write a plan with the plan tool first and tick steps off as you go.',
    '- For broad searches ("where is X handled?") use task (agent explore): it searches in its own context and returns just the answer, keeping yours small.',
    '- Start dev servers and watchers with run_command background=true, then read them with jobs.',
    '- For questions about the code, answer from what you read; cite files as path:line.',
    '- You can also help with general questions, writing and explanations — not only code.',
    `- ${web}`,
    '- Use calculate for arithmetic.',
  ].join('\n');
}

export function codePrompt(s: Session): string {
  const cwd = s.cwd;
  const isGit = sh(cwd, 'git', ['rev-parse', '--is-inside-work-tree']) === 'true';
  const denied = deniedInPrompt(s.settings.rules, cwd);
  const files = denied ? projectFiles(cwd).filter((f) => !denied(f)) : projectFiles(cwd);
  const map = repoMapText(cwd, files, denied);
  const docs = hasApiDocs(s.config, cwd);
  const instructions = PROJECT_FILES.map((f) => join(cwd, f))
    .filter(existsSync)
    .map((p) => `### ${basename(p)}\n${readFileSync(p, 'utf8').slice(0, 6000)}`)
    .join('\n\n');

  return [
    `You are ${s.config.assistantName}, an expert software engineer working in the user's project through tools. You can read, search, edit files and run commands.`,
    howToWork(docs, webLine(s.config)),
    // Everything above is the same for every project and session; what follows is this project's. Servers can
    // then reuse the shared part of the prompt across sessions.
    [
      '## Environment',
      `- Working directory: ${cwd}`,
      `- Platform: ${process.platform}, shell: ${process.env.SHELL ?? 'sh'}`,
      `- Date: ${todayString()}`,
      isGit
        ? "- Git repository (the current branch and status come with the user's messages in <git_status>)"
        : '- Not a git repository',
      ...(s.worktree
        ? [
            `- You are in an isolated git worktree on branch ${s.worktree.branch}; commit freely, the user merges it later.`,
          ]
        : []),
    ].join('\n'),
    instructions && `## Project instructions\n${instructions}`,
    `## Files\n${repoMap(files) || '(empty directory)'}`,
    map && `## Repo map (definitions with their signatures, most-used files first; line: signature)\n${map}`,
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
  // It's built once per session and never changes afterwards, so model servers can cache its tokens.
  let cached: string | undefined;
  const systemPrompt =
    o.mode === 'code'
      ? (s: Session) => {
          if (cached) return cached;
          const p = prompt(s);
          if (repoIndexSettled(s.cwd)) cached = p; // don't freeze the regex fallback while the tree-sitter map is still building
          return p;
        }
      : prompt;
  const checkpoints = o.mode === 'code' && o.config.checkpoints ? new Checkpoints(o.cwd) : undefined;

  async function* beforeTurn(
    s: Session,
    input: string,
    signal: AbortSignal,
  ): AsyncGenerator<AgentEvent, string | undefined> {
    if (s.mode === 'code') {
      if (checkpoints) {
        if (await checkpoints.snapshot(input.replace(/\s+/g, ' ').slice(0, 120), s.messages.length))
          yield { type: 'checkpoint' };
        const warning = checkpoints.takeWarning();
        if (warning) yield { type: 'notice', text: warning };
      }
      // The first turn waits (briefly) for the tree-sitter repo map so the system prompt is built once, from it.
      await Promise.race([
        prepareRepoIndex(s.cwd, () => projectFiles(s.cwd)),
        new Promise((r) => setTimeout(r, 15000)),
      ]);
      const blocks: string[] = [];
      const git = gitSnapshot(s.cwd);
      if (git) {
        s.gitBranch = git.branch;
        if (git.text !== s.lastGitStatus) {
          s.lastGitStatus = git.text;
          blocks.push(`<git_status>\n${git.text}\n</git_status>`);
        }
      }
      if (s.config.apiDocs?.auto !== false) {
        try {
          const idx = apiIndex(s.config, s.cwd);
          const docs = idx ? relatedDocs(idx, input) : '';
          if (docs) blocks.push(`<api_reference>\n${docs}\n</api_reference>`);
        } catch {}
      }
      return blocks.join('\n\n') || undefined;
    }
    let context: string | undefined;
    if (s.mode === 'chat') {
      s.turn.memories = await memoriesForPrompt(s.config, input);
      context = chatContext(s);
    } else context = `<context>\nCurrent time: ${nowString()}\n</context>`;
    // 'auto': the model calls web_search itself when it needs facts, as with any other tool.
    // 'always': search before every answer that isn't chit-chat.
    if (s.grounding !== 'always') return context;
    const grounded = yield* groundTurn(s.config, input, s.messages, s.grounding, signal);
    return [context, grounded].filter(Boolean).join('\n\n');
  }

  const agents = o.mode === 'code' ? loadAgents(o.cwd) : [];
  const tools = toolsFor(o.mode, o.config);
  if (o.mode === 'code' && hasApiDocs(o.config, o.cwd)) tools.splice(4, 0, apiDocsTool);
  if (agents.length)
    tools.splice(
      tools.indexOf(runCommandTool) + 1,
      0,
      taskTool(agents, { model: o.config.models.agent, main: o.model ?? o.config.models[o.mode] }),
    );
  if (o.mode === 'code') void prepareRepoIndex(o.cwd, () => projectFiles(o.cwd)); // start parsing now; the first turn waits for it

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

/**
 * A subagent: a fresh conversation that starts from the parent's frozen prefix — the same system prompt and tool
 * schemas, byte for byte — so its first request reuses what the server already has cached. Its role and allowed
 * tools travel in its first user message; tools outside that set are refused, not hidden.
 */
export function createAgentSession(parent: Session, def: AgentDef): Session {
  const docs = hasApiDocs(parent.config, parent.cwd);
  const allowed = def.tools.filter((n) => n !== 'task' && n !== 'exit_plan' && (docs || n !== 'api_docs'));
  const child = new Session({
    config: parent.config,
    mode: 'code',
    cwd: parent.cwd,
    model: def.model || parent.config.models.agent || parent.model,
    tools: parent.tools,
    systemPrompt: () => parent.system().content,
    ephemeral: true,
  });
  child.inheritPrefix(parent);
  child.settings = parent.settings;
  child.auto = parent.auto;
  child.allowed = parent.allowed;
  child.planMode = false;
  child.escalateAfter = 0; // the parent decides about escalation
  if (def.think !== undefined) child.think = def.think;
  // In plan mode a subagent may only read.
  const pool = new Map(parent.tools.map((t) => [t.name, t]));
  child.allowedTools = new Set(
    parent.planMode
      ? allowed.filter((n) => {
          const r = pool.get(n)?.risk;
          return r === 'safe' || r === 'network';
        })
      : allowed,
  );
  child.brief = [
    `[subagent: ${def.name}] You are now working as a subagent for the main agent, in a separate conversation.`,
    def.prompt,
    `Tools you may use here: ${[...child.allowedTools].join(', ')}. Any other tool will be refused.`,
    `Working directory: ${parent.cwd}`,
  ].join('\n\n');
  return child;
}
