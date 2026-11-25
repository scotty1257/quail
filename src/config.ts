import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';

export type Mode = 'ask' | 'chat' | 'code';

export interface Config {
  host: string;
  userName: string;
  assistantName: string;
  /** `agent` runs subagents (empty = the session's current model, so nothing has to swap in). */
  models: { ask: string; chat: string; code: string; heavy: string; fast: string; embed: string; agent: string };
  think: Record<Mode, boolean>;
  /** Context window (num_ctx) per model; `default` applies to everything else. */
  context: Record<string, number>;
  /** keep_alive per model; `default` applies to everything else. */
  keepAlive: Record<string, string>;
  temperature: Record<Mode, number>;
  /** Start code mode with auto-approve on. Toggle any time with shift+tab or /auto. */
  autoApprove: boolean;
  /** Network tools (web_search, fetch_url) run without asking. */
  autoApproveNetwork: boolean;
  maxSteps: number;
  /** Hand a struggling turn to the heavy model after this many failures (0 = never). */
  escalateAfter: number;
  /** Ground ask/chat answers in a web search: off | auto (factual questions) | always. */
  grounding: 'off' | 'auto' | 'always';
  /** Snapshot the project before each code-mode turn so /rewind can restore it. */
  checkpoints: boolean;
  /** Run auto-approved shell commands in a macOS sandbox that only allows writes inside the project. */
  sandbox: boolean;
  /** Load the model in the background at startup. */
  warmup: boolean;
  /** City for weather in `quail today` (empty = skip weather). */
  location: string;
  web: {
    provider: 'auto' | 'ollama' | 'brave' | 'searxng' | 'duckduckgo' | 'none';
    searxngUrl: string;
  };
  theme: { accent: string; accent2: string };
  /** Saved permission rules like "run_command(npm test*)" or "edit_file(src/**)". deny > ask > allow. */
  permissions: { allow: string[]; deny: string[]; ask: string[] };
  /** Shell hooks on agent events (see README). */
  hooks: Hook[];
  /** Automatic checks in code mode. */
  checks: Checks;
  /** A shell command whose first output line is shown in the status line (gets session JSON on stdin). */
  statusLine: string;
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop';
export interface Hook {
  event: HookEvent;
  /** Regex matched against the tool name (PreToolUse/PostToolUse). Empty = every tool. */
  match?: string;
  command: string;
  /** Seconds (default 60). */
  timeout?: number;
}
export interface Checks {
  /** Fast check run after every edit (e.g. "npx tsc --noEmit"); failures are appended to the edit result. */
  afterEdit: string;
  /** Run before a turn that changed files may finish (e.g. "npm test"); failures go back to the model. */
  verify: string;
  /** How many times verify may send the model back to fix things in one turn. */
  maxRounds: number;
}

export const DEFAULTS: Config = {
  host: process.env.OLLAMA_HOST ?? 'http://127.0.0.1:11434',
  userName: '',
  assistantName: 'quail',
  models: {
    ask: 'qwen3.5:4b',
    chat: 'qwen3.5:4b',
    code: 'qwen3.5:4b',
    heavy: 'qwen3.8:27b-mlx',
    fast: 'qwen3.5:4b',
    embed: 'embeddinggemma',
    agent: '',
  },
  think: { ask: false, chat: false, code: true },
  context: { default: 16384, 'qwen3.8:27b-mlx': 8192 },
  keepAlive: { default: '30m', 'qwen3.8:27b-mlx': '3m' },
  temperature: { ask: 0.6, chat: 0.7, code: 0.2 },
  autoApprove: false,
  autoApproveNetwork: true,
  maxSteps: 30,
  escalateAfter: 3,
  grounding: 'auto',
  checkpoints: true,
  sandbox: true,
  warmup: true,
  location: '',
  web: { provider: 'auto', searxngUrl: '' },
  theme: { accent: '#f4a261', accent2: '#e76f51' },
  permissions: { allow: [], deny: [], ask: [] },
  hooks: [],
  checks: { afterEdit: '', verify: '', maxRounds: 2 },
  statusLine: '',
};

const xdg = (envVar: string, fallback: string) => process.env[envVar] || join(homedir(), fallback);
export const CONFIG_DIR = join(xdg('XDG_CONFIG_HOME', '.config'), 'quail');
export const DATA_DIR = process.env.QUAIL_DATA_DIR || join(xdg('XDG_DATA_HOME', '.local/share'), 'quail');
export const CONFIG_PATH = join(CONFIG_DIR, 'config.toml');
export const PERSONA_PATH = join(CONFIG_DIR, 'persona.md');
export const COMMANDS_DIR = join(CONFIG_DIR, 'commands');
export const AGENTS_DIR = join(CONFIG_DIR, 'agents');

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v;
  return out as T;
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return structuredClone(DEFAULTS);
  try {
    return merge(structuredClone(DEFAULTS), parse(readFileSync(CONFIG_PATH, 'utf8')));
  } catch (e) {
    throw new Error(`Could not parse ${CONFIG_PATH}: ${(e as Error).message}`);
  }
}

export const numCtx = (c: Config, model: string) => c.context[model] ?? c.context.default ?? 16384;
export const keepAlive = (c: Config, model: string) => c.keepAlive[model] ?? c.keepAlive.default ?? '30m';

export const CONFIG_TEMPLATE = `# quail configuration — every key is optional; defaults shown.

# host = "http://127.0.0.1:11434"
# userName = ""            # what the assistant calls you
# assistantName = "quail"
# autoApprove = false      # start code mode in auto mode (shift+tab toggles)
# autoApproveNetwork = true
# maxSteps = 30
# escalateAfter = 3        # failures before handing a turn to the heavy model (0 = never)
# grounding = "auto"       # off | auto | always — web-search facts before answering (needs search)
# checkpoints = true       # snapshot the project each code turn (/rewind)
# sandbox = true           # auto-mode commands can only write inside the project
# warmup = true            # load the model in the background at startup
# location = ""            # city for weather in "quail today"
# statusLine = ""          # shell command; its first line shows in the status bar (session JSON on stdin)

[models]
# ask   = "qwen3.5:4b"
# chat  = "qwen3.5:4b"
# code  = "qwen3.5:4b"
# heavy = "qwen3.8:27b-mlx"   # /heavy in code or chat
# fast  = "qwen3.5:4b"        # summaries, titles, grounding, shell commands
# embed = "embeddinggemma"    # semantic memory (ollama pull embeddinggemma)
# agent = ""                  # subagents (empty = current model, avoids swapping models)

[think]
# ask = false
# chat = false
# code = true

[context]                      # num_ctx per model
# default = 16384
# "qwen3.8:27b-mlx" = 8192

[web]
# provider = "auto"   # auto | ollama (OLLAMA_API_KEY) | brave (BRAVE_API_KEY) | searxng | duckduckgo (no key) | none
#                     # auto picks the first that is set up, falling back to duckduckgo
# searxngUrl = "http://localhost:8080"

[theme]
# accent = "#f4a261"
# accent2 = "#e76f51"

[permissions]                  # deny > ask > allow; also per project in .quail/settings.toml
# allow = ["run_command(npm test*)", "edit_file(src/**)"]
# deny  = ["run_command(git push*)", "read_file(.env*)"]
# ask   = ["write_file"]

[checks]                       # code mode; also per project in .quail/settings.toml
# afterEdit = "npx tsc --noEmit"   # after every edit; failures are shown to the model
# verify = "npm test"              # before finishing a turn that changed files
# maxRounds = 2

# [[hooks]]                    # PreToolUse | PostToolUse | UserPromptSubmit | Stop
# event = "PostToolUse"
# match = "edit_file|write_file"
# command = "npx prettier --write \"$QUAIL_FILE\""
`;

export function ensureConfigFile(): string {
  mkdirSync(CONFIG_DIR, { recursive: true });
  if (!existsSync(CONFIG_PATH)) writeFileSync(CONFIG_PATH, CONFIG_TEMPLATE);
  return CONFIG_PATH;
}

export function readPersona(): string {
  try {
    return readFileSync(PERSONA_PATH, 'utf8').trim();
  } catch {
    return '';
  }
}
