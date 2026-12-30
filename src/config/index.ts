import { existsSync, readFileSync } from 'node:fs';
import { parse, TomlError } from 'smol-toml';
import { missingProfileAdvice } from '../advice';
import { DATA_KINDS, type DataKind } from '../autonomy/label';
import { DEFAULT_LOCAL_PORT, DEFAULT_PROVIDERS, localProvider, type Provider, setProviders } from '../llm/providers';
import { remoteContextLength } from '../llm/remotecontext';
import type { ThinkLevel } from '../llm/thinklevels';
import type { McpServerConfig } from '../mcp/transport';
import { localContextWindow, tunedContextWindow } from '../models/local';
import { loadProfile, profilePath } from '../models/profile';
import { configPath, personaPath } from '../paths';
import { writePrivateFile } from '../privatefs';
import { type ConfigIssue, readHours, readTimes, validateConfig } from './check';
import { checkServerVariables, exportAdvice, headerAdvice, serverEnvAdvice } from './envvars';
import { checkHookMatches } from './hookmatch';
import { knownTools } from './namedtools';
import { checkRules, lineFinder } from './rules';

export type Mode = 'ask' | 'chat' | 'code' | 'work';

/** Every mode a session can run in, in the order lists and error messages name them. */
export const MODES: readonly Mode[] = ['ask', 'chat', 'code', 'work'];

/** Whether a value read from outside (a subcommand, a saved session, a request body) names a mode. */
export const isMode = (m: unknown): m is Mode => MODES.includes(m as Mode);

/**
 * The modes that work in a project folder: code, and work (documents and research). Both edit files and run
 * commands there, so both get the same guards: approvals, auto mode with its sandbox, and checkpoints. Anything that
 * protects code mode's folder asks this, so work mode can never be treated more loosely than code.
 */
export const isProjectMode = (m: unknown): m is 'code' | 'work' => m === 'code' || m === 'work';

/** The sampler settings /tune sets for a model. */
export type SamplingKey = 'temperature' | 'topP' | 'topK' | 'minP' | 'presencePenalty' | 'repeatPenalty';

export interface Config {
  host: string;
  userName: string;
  assistantName: string;
  /**
   * `agent` runs subagents (empty = the session's current model, so nothing has to swap in). `assistant` does the
   * assistant's own work, outside any chat (empty = the chat model).
   */
  models: {
    ask: string;
    chat: string;
    code: string;
    /** Work mode's model. Left out of the config file, it follows `code` (see loadConfig). */
    work: string;
    heavy: string;
    fast: string;
    embed: string;
    agent: string;
    assistant: string;
  };
  think: Record<Mode, boolean>;
  /** "router": think on the first step after a user message and after failures, not when carrying on after a successful tool call. "fixed": always as `think` says. */
  thinking: {
    policy: 'router' | 'fixed';
    /** The level each model starts at, keyed by the full model id as `Session.model` holds it (`/think` saves here). */
    models: Record<string, ThinkLevel>;
  };
  /** Per-request limits: seconds without a new token (a stall), and a decode cap (0 = none). A runaway request is retried once without thinking. */
  watchdog: { requestSec: number; maxTokens: number };
  /** Context window (num_ctx) per model; `default` applies to everything else. */
  context: Record<string, number>;
  /** keep_alive per model; `default` applies to everything else. */
  keepAlive: Record<string, string>;
  temperature: Record<Mode, number>;
  /**
   * The sampling the owner set for a model with /tune, a table per value keyed by the full model id as `Session.model`
   * holds it. It wins over `temperature` and over a model's recommended sampling, in every mode (src/models/tune.ts).
   */
  tune: Record<SamplingKey, Record<string, number>>;
  /** Start code and work mode with auto-approve on. Toggle any time with shift+tab or /auto. */
  autoApprove: boolean;
  /** Network tools (web_search, fetch_url) run without asking. */
  autoApproveNetwork: boolean;
  maxSteps: number;
  /** The OpenRouter model generate_image draws with where pictures aren't drawn here (`images`). */
  imageModel: string;
  /** Hand a struggling turn to the heavy model after this many failures (0 = never). */
  escalateAfter: number;
  /**
   * What a stuck turn gets from the heavy model: 'consult' asks it for advice in a request of its own and the turn
   * carries on with the session's model; 'handover' gives it the rest of the turn.
   */
  escalation: 'consult' | 'handover';
  /** Ground ask/chat answers in a web search: off | auto (factual questions) | always. */
  grounding: 'off' | 'auto' | 'always';
  /** Snapshot the project before each code-mode or work-mode turn so /rewind can restore it. */
  checkpoints: boolean;
  /** Start `ollama serve` when the (local) server isn't running. */
  startOllama: boolean;
  /**
   * quail's own llama-server, behind the built-in `local` provider. It serves every GGUF in a folder (router mode) and
   * `local/<id>` picks one by the id the server gives it (src/models/local.ts). models: the folder (`~` is the home
   * folder); port: where it listens on 127.0.0.1; args: extra llama-server arguments, passed on to each model's
   * server; start: start it in the background when it isn't running (src/models/llamastart.ts).
   * Only the user's config sets this: project settings never read it, so a repo can't choose what quail runs.
   */
  local: LocalServer;
  /**
   * Pictures drawn on this Mac by stable-diffusion.cpp (src/images). local: draw here and never through OpenRouter;
   * other systems always use OpenRouter (`imageModel`). server: the `sd-server` program; model: the folder of the
   * model's files. `~` is the home folder in both. The model isn't in `~/models`, whose files are all offered as chat
   * models. Only the user's config sets this, as it says what quail runs.
   */
  images: { local: boolean; server: string; model: string };
  /** Run auto-approved shell commands and language servers in a macOS sandbox that only allows writes inside the project. */
  sandbox: boolean;
  /** Load the model in the background at startup. */
  warmup: boolean;
  /**
   * Send the model's earlier reasoning back with its messages ("preserve") or not ("drop"), per model.
   * Templates that render every past <think> block (Qwen3.5+/ornith) need "preserve" for the cache to match what
   * the model generated; others re-process less context with "drop". `quail bench forced --reasoning` measures it.
   */
  reasoning: { replay: Record<string, 'preserve' | 'drop'> };
  /** Compact at `trigger` of the usable context down to about `target`, at most once per `cooldownSteps` requests (unless nearly full). */
  compaction: { trigger: number; target: number; cooldownSteps: number };
  /** Record per-request performance (cache reuse, prefill, decode) to <data>/telemetry/*.jsonl. Local only. */
  telemetry: boolean;
  /** Days of telemetry to keep (0 = forever). */
  telemetryDays: number;
  /** Checkpoints of projects not touched for this many days are deleted (0 = never). */
  checkpointDays: number;
  /**
   * Where the user is, for the weather, places and directions. Empty: by IP address (quail web asks for the town), and
   * `quail today` skips the weather.
   */
  location: string;
  web: {
    provider: 'auto' | 'tinyfish' | 'ollama' | 'brave' | 'firecrawl' | 'searxng' | 'duckduckgo' | 'none';
    searxngUrl: string;
    /** quail web: the address the browser uses, https://host (passkeys are bound to its host name). */
    origin: string;
    /** quail web: the port it listens on. */
    port: number;
  };
  /**
   * fullscreen: draw in the terminal's alternate screen with a scrollable transcript.
   * mouse: in fullscreen, also scroll the transcript with the mouse wheel (then hold Option/Shift to select text).
   *   Off by default: the keyboard scrolls (option/shift+↑↓, PgUp/PgDn) and the mouse selects text as usual.
   * notify: show working/idle in the terminal title, and ring the bell when a turn of notifyAfter seconds or more ends.
   */
  ui: {
    fullscreen: boolean;
    mouse: boolean;
    notify: boolean;
    notifyAfter: number;
    notifyStyle: 'bell' | 'system' | 'both';
    links: 'auto' | 'on' | 'off';
    background: 'auto' | 'dark' | 'light';
    /** Inline mode: a resize clears only the screen, keeping the terminal's earlier scrollback (see resizeClear). */
    preserveScrollback: boolean;
  };
  /**
   * Read answers aloud (toggle with /say). engine: caramel (the Caramel-2 voice, made on this machine with MLX from
   * the repo in ttsModel, empty = caramel-2 in the voice folder) or say (macOS `say`, also the fallback when Caramel-2
   * isn't installed). With caramel, name is a Caramel-2 voice (caramel-2-female), tone a delivery tone (normal), and
   * bestOf how many takes to make and keep the cleanest of (1–4); with say, name is a `say -v` voice and rate words
   * per minute (below 50 = the system rate). Voice input (ctrl+t in the prompt) records with sox or ffmpeg and
   * transcribes locally with whisper.cpp: input turns it off, whisper names the binary (empty = whisper-cli or
   * whisper-cpp on PATH), model is a ggml file (empty = ggml-base.en.bin in the data folder), and recording stops
   * itself after maxSeconds.
   */
  voice: {
    speak: boolean;
    engine: 'caramel' | 'say';
    name: string;
    rate: number;
    ttsModel: string;
    tone: string;
    bestOf: number;
    input: boolean;
    recorder: 'auto' | 'sox' | 'ffmpeg';
    whisper: string;
    model: string;
    language: string;
    maxSeconds: number;
  };
  /**
   * MCP servers: [mcp.servers.<name>] with command, args, env (stdio) or url, headers (HTTP), and enabled, trust,
   * startup_timeout. On a Mac, one with a command also takes permissions and sandbox, for what quail keeps it away
   * from; those two and `enabled = false` work for a plugin's server too, in a table of its name without a command.
   */
  mcp: { servers: Record<string, McpServerConfig> };
  /** Saved permission rules like "run_command(npm test*)" or "edit_file(src/**)". deny > ask > allow. */
  permissions: {
    allow: string[];
    deny: string[];
    ask: string[];
    /**
     * Once a conversation has read a secret, network calls ask first, even in auto mode and under allow rules
     * (src/agent/egress.ts). Only the user's config can turn it off, not a project file.
     */
    askNetworkAfterSecrets: boolean;
  };
  /** Shell hooks on agent events (see README). */
  hooks: Hook[];
  /** Automatic checks in code mode. */
  checks: Checks;
  /** A shell command whose first output line is shown in the status line (gets session JSON on stdin). */
  statusLine: string;
  /** Language servers: extension or server id → command line ("off" disables). Unset = auto-detect. */
  lsp: Record<string, string>;
  /** Exact API reference retrieval (see apidocs.ts). */
  apiDocs: { paths: string[]; auto: boolean };
  /**
   * "core": the model is shown a fixed core tool set plus tool_search/call_tool for the long tail (fewer schemas
   * to choose from, and the declared list never changes). "all": every tool declared up front.
   */
  tools: { surface: 'core' | 'all'; maxOutputTokens: number };
  /** Guard rails for file edits. */
  edits: { maxRewriteLines: number };
  /**
   * How code mode's working rules are written. checklist: one short numbered rule per line, for small local models.
   * prose: a few paragraphs that leave judgement to the model, for strong hosted ones. auto picks by the model that
   * starts the conversation (hosted gets prose); a conversation keeps its choice so its cached prefix stays the same.
   */
  prompts: { style: 'auto' | 'checklist' | 'prose' };
  /** Active performance profile (see `quail profile`); empty = none. */
  profile: string;
  /**
   * What quail remembers about you. capture: auto saves facts from every conversation without asking (with a notice
   * and /memory undo), ask offers them for review when a chat ends, off saves only what you or the model save.
   */
  memory: {
    capture: 'auto' | 'ask' | 'off';
    /** The quail web server this Mac's memory syncs with (`quail remote login`). Empty: memory stays on this Mac. */
    remote: string;
  };
  /**
   * The assistant: what quail does by itself, off until the owner turns it on. Only the user's config sets it, and
   * `sources`, `share` and `mail`: a project file that could would let a repository decide what quail does unasked. The
   * numbers the owner needn't choose are in src/autonomy/numbers.ts.
   */
  assistant: {
    /** The main switch. Without it nothing else here does anything. */
    on: boolean;
    /** Tells the owner things and prepares them unasked. Off, it only does what was asked for. */
    initiative: boolean;
    /** When it keeps quiet, as `22:00-7:30`; empty for never (quietAt). */
    quietHours: string;
    /** When the summaries come, as `8:00, 18:00`; empty for none (digestTimes). */
    digests: string;
    /** The most dollars a day its work on hosted models may cost. */
    spendPerDay: number;
    /** Notifications name what they are about. Off by default: a notification shows on a locked screen. */
    noticeDetails: boolean;
    /** Shows what waits for the owner on the phone, through quail on the web. */
    phone: boolean;
    /** Opens Quail.app at login, so the assistant runs without the owner opening it. */
    openAtLogin: boolean;
    /** How the owner gets around, for when to leave. off: quail says when a thing starts, not when to leave. */
    travelBy: 'off' | 'car' | 'bike' | 'foot';
    /** The address the owner leaves from. Empty: `location`, if that is an address. */
    travelFrom: string;
  };
  /** What the assistant may look at by itself. */
  sources: { calendar: boolean; reminders: boolean; mail: boolean };
  /**
   * What may go to a model that isn't on this Mac, and the calendar also into the words of a web search (sharedKinds).
   * toolPictures: the pictures quail's tools take of pages, mockups, 3D views and picture files
   * (src/agent/sharedpicture.ts).
   */
  share: { calendar: boolean; mail: boolean; toolPictures: boolean };
  /** The owner's mail account, written by `quail mail setup`. The password is never here. */
  mail: {
    address: string;
    /** What to sign in with, where it isn't the address. */
    user: string;
    /** The server that receives, as host:port. */
    imap: string;
    /** The server that sends, as host:port. */
    smtp: string;
    /** The server whose word on who sent a mail counts: the name it signs its Authentication-Results with. */
    trust: string;
  };
  /** Models whose context is pinned by the active profile (num_ctx is then never sent). Set by loadConfig. */
  pinned?: string[];
  /** The config file didn't parse (only set for `quail doctor`, which carries on with the defaults). */
  configError?: string;
  /** Problems found in config.toml as it was read (unknown keys, wrong types). See currentIssues for those there are now. */
  configIssues?: ConfigIssue[];
  /** The addresses of MCP servers that are no longer in `mcp`: they may still run (followServers). */
  pastServerUrls?: string[];
  /** Set when the active profile can't be loaded (reported by the CLI). */
  profileError?: string;
  /** Model names that stand for another model. loadConfig adds the active profile's (base → pinned build). */
  aliases?: Record<string, string>;
  /** Hosted OpenAI-compatible APIs. Use a model as `<provider>/<model>`, e.g. "openrouter/nousresearch/hermes-4-405b". */
  providers: Record<string, Provider>;
}

/** The `[local]` table (Config.local). */
export interface LocalServer {
  /** The folder of GGUF models (`--models-dir`). */
  models: string;
  port: number;
  args: string[];
  start: boolean;
  /**
   * Save each mode's prompt cache to disk after a session's first reply and restore it before the next session's
   * first request, so a new session skips re-reading the system prompt and tools (src/llm/slotcache.ts).
   */
  slotCache: boolean;
  /** The context window (`--ctx-size`) /tune set for a model, keyed by its id in the folder; else quail's usual one. */
  ctxSize: Record<string, number>;
  /** The same for how many prompt tokens it reads at a time (`--ubatch-size`). */
  batchSize: Record<string, number>;
}

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop';
export interface Hook {
  event: HookEvent;
  /** Regex matched against the tool name (PreToolUse/PostToolUse). Empty = every tool. */
  match?: string;
  command: string;
  /** Seconds (default 60). Anything but a number above 0 means the default (see hookTimeout). */
  timeout?: number;
  /**
   * PreToolUse only: when the hook fails (can't start, times out, is killed, exits other than 0 or 2), block the
   * call instead of letting it run. For a security hook, failing open is worse than having no hook. Default false.
   */
  failClosed?: boolean;
}
export interface Checks {
  /** Fast check run after every edit (e.g. "npx tsc --noEmit"); failures are appended to the edit result. */
  afterEdit: string;
  /** Run before a turn that changed files may finish (e.g. "npm test"); failures go back to the model. */
  verify: string;
  /** How many times verify may send the model back to fix things in one turn. */
  maxRounds: number;
  /** When verify is empty: detect the project's build ("build"), build + tests ("test"), or nothing ("off"). */
  auto: 'off' | 'build' | 'test';
  /** After each edit, check the edited file with its language server (instant compiler errors). */
  lspDiagnostics: boolean;
  /**
   * Before a turn that edited files finishes, send the model back once to check its work against the task and try
   * new behaviour the tests don't cover (src/agent/finishnudges.ts). Off by default until an eval shows it helps.
   */
  finishGate?: boolean;
  /**
   * When a reply with no tool calls ends by announcing a step ("Let me check the logger."), send the model back to
   * take it, at most twice a turn. Off by default until an eval shows it helps.
   */
  continueOnAnnounce?: boolean;
  /**
   * When a command fails again after the model edited the same file before both failures, append a note to that
   * result asking it to find the failing assertion and state the cause before editing again, once a turn
   * (src/agent/stuck.ts). Off by default until an eval shows it helps.
   */
  stuckNudge?: boolean;
  /**
   * Before a turn that edited UI files (pages, components, styles, app views) finishes, send the model back once to
   * run what it built and use it (src/agent/finishnudges.ts). Only the user's config sets it, never a project file.
   */
  tryIt?: boolean;
}

export const DEFAULTS: Config = {
  host: 'http://127.0.0.1:11434',
  userName: '',
  assistantName: 'quail',
  models: {
    // One server holds one model, so every role uses it: nothing swaps, and escalation to heavy is a no-op.
    ask: 'local/ornith-35b-gguf',
    chat: 'local/ornith-35b-gguf',
    code: 'local/ornith-35b-gguf',
    work: 'local/ornith-35b-gguf',
    heavy: 'local/ornith-35b-gguf',
    fast: 'local/ornith-35b-gguf',
    // Semantic memory is off until an embedding model is set (keyword recall still works).
    embed: '',
    agent: '',
    assistant: '',
  },
  // work thinks like code: it edits files with exact old_string copies, where a step of reasoning pays.
  think: { ask: false, chat: false, code: true, work: true },
  thinking: { policy: 'router', models: {} },
  watchdog: { requestSec: 300, maxTokens: 32768 },
  context: { default: 131072 },
  keepAlive: { default: '30m' },
  // work sits between code (exact edits) and chat (prose): low enough to copy old_string exactly.
  temperature: { ask: 0.6, chat: 0.7, code: 0.2, work: 0.3 },
  tune: { temperature: {}, topP: {}, topK: {}, minP: {}, presencePenalty: {}, repeatPenalty: {} },
  autoApprove: false,
  autoApproveNetwork: true,
  maxSteps: 30,
  imageModel: 'google/gemini-3.1-flash-image',
  escalateAfter: 3,
  escalation: 'consult',
  grounding: 'auto',
  checkpoints: true,
  sandbox: true,
  startOllama: true,
  local: {
    models: '~/models',
    port: DEFAULT_LOCAL_PORT,
    // The setup measured on the 48 GB Mac (docs/performance.md): one slot so the whole cache serves the one
    // conversation, the model's own chat template (tool calls need it), all layers on the GPU. The 128k window and
    // flash attention aren't here: the models preset sets them per model, with flash attention off and a smaller
    // window where Metal can't run it (src/models/llamastart.ts). A flag here would win over the preset.
    args: ['-np', '1', '--jinja', '-ngl', '99'],
    start: true,
    slotCache: true,
    ctxSize: {},
    batchSize: {},
  },
  images: {
    local: true,
    server: '~/models-image/stable-diffusion.cpp/app/sd-server',
    model: '~/models-image/qwen-image-2.1-omni',
  },
  warmup: true,
  telemetry: true,
  telemetryDays: 90,
  checkpointDays: 30,
  compaction: { trigger: 0.78, target: 0.35, cooldownSteps: 4 },
  reasoning: { replay: { default: 'drop' } },
  location: '',
  web: { provider: 'auto', searxngUrl: '', origin: '', port: 4318 },
  ui: {
    fullscreen: true,
    mouse: false,
    notify: true,
    notifyAfter: 20,
    notifyStyle: 'bell',
    links: 'auto',
    background: 'auto',
    preserveScrollback: true,
  },
  voice: {
    speak: false,
    engine: 'caramel',
    name: 'caramel-2-female',
    rate: 1,
    ttsModel: '',
    tone: 'normal',
    bestOf: 1,
    input: true,
    recorder: 'auto',
    whisper: '',
    model: '',
    language: 'en',
    maxSeconds: 60,
  },
  mcp: { servers: {} },
  permissions: { allow: [], deny: [], ask: [], askNetworkAfterSecrets: true },
  hooks: [],
  checks: {
    afterEdit: '',
    verify: '',
    maxRounds: 3,
    auto: 'build',
    lspDiagnostics: true,
    finishGate: false,
    continueOnAnnounce: false,
    stuckNudge: false,
    tryIt: false,
  },
  statusLine: '',
  lsp: {},
  apiDocs: { paths: [], auto: true },
  tools: { surface: 'core', maxOutputTokens: 4000 },
  edits: { maxRewriteLines: 40 },
  prompts: { style: 'auto' },
  profile: '',
  aliases: {},
  memory: { capture: 'auto', remote: '' },
  assistant: {
    on: false,
    initiative: false,
    quietHours: '22:00-7:30',
    digests: '8:00, 18:00',
    spendPerDay: 3,
    noticeDetails: false,
    phone: false,
    openAtLogin: false,
    travelBy: 'off',
    travelFrom: '',
  },
  sources: { calendar: false, reminders: false, mail: false },
  share: { calendar: true, mail: false, toolPictures: false },
  mail: { address: '', user: '', imap: '', smtp: '', trust: '' },
  providers: DEFAULT_PROVIDERS,
};

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function merge<T>(base: T, over: unknown): T {
  if (!isObj(base) || !isObj(over)) return (over ?? base) as T;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? merge(out[k], v) : v;
  return out as T;
}

/** Looks like a credential: an API key prefix, or a long run of key-ish characters. */
export const SECRETISH =
  /\b(?:sk|pk|rk|ghp|gho|github_pat|xox[abp]|AKIA|AIza|hf)[-_][A-Za-z0-9_-]{8,}|\b[A-Za-z0-9_-]{32,}\b/g;

/**
 * smol-toml's message quotes the offending line and the ones around it. Any of them can hold a password, and this text
 * is shown by the doctor and the app, so only the number of the line and the name it sets are kept. The line can be a
 * good one, too: when something is left open, the parser stops on the next. Explain the two mistakes people actually
 * make: shell syntax (`export KEY=value`, `KEY=value`) and unquoted strings.
 */
export function explainTomlError(message: string): string {
  const lines = message.split('\n');
  // The quoted line the caret (^) points at. smol-toml leaves out an empty line, and its caret with it.
  const caret = lines.findIndex((l) => /^\s*\^\s*$/.test(l));
  const line = caret > 0 ? lines[caret - 1] : undefined;
  // A quoted line starts with its number, padded where the next one has a digit more (`9 :  code = x`).
  const number = (l: string) => /^(\d+) *:/.exec(l)?.[1];
  const near = lines.map(number).find((n) => n);
  const code = line?.replace(/^\d+ *:\s*/, '') ?? '';
  // A value has to follow: a line of a private key can end in =, and what is before it is no name.
  const name = /^([\w.-]{1,64})\s*=\s*[^\s=]/.exec(code)?.[1].replace(SECRETISH, '…');
  const where = line ? ` (line ${number(line)}${name ? `, \`${name} = …\`` : ''})` : near ? ` (near line ${near})` : '';
  let out = `${lines[0]}${where}`;
  if (/^(export\s+)?[A-Z][A-Z0-9_]{0,63}=/.test(code)) {
    const name = code.replace(/^export\s+/, '').split('=')[0];
    out += `\n\nThat line is shell syntax, not TOML. Environment variables don't go in this file: remove the line and put \`export ${name}=…\` in your shell profile (e.g. ~/.zshrc), or set apiKeyEnv = "${name}" on the provider.`;
  } else if (/=\s*[^"'[{\d\s tf-]/.test(code)) out += '\n\nText values need quotes, e.g. model = "qwen3.5:4b".';
  return out;
}

/** `KEY=value` or `export KEY=value`, as a shell profile has it; `KEY="value"` is TOML too. */
const SHELL_LINE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=/;

/**
 * Parse config text. A shell-style line that isn't TOML (`KEY=value`, `export KEY=value`: usually an API key pasted
 * into the wrong file) is skipped with a warning instead of stopping quail; any other syntax error still throws.
 * Only the line the parser stopped at is judged, so what is valid TOML is kept: `KEY="value"` in a server's env
 * table, or a line of a long string that happens to look like one. The servers' variables are checked, and come back
 * as text (checkServerVariables), and so are the permission rules (checkRules) and the tools hooks name. Those can be
 * tools of the MCP servers in `running`, the text's own when left out.
 */
export function parseConfigText(
  text: string,
  running?: Config,
): { raw: Record<string, unknown>; skipped: ConfigIssue[] } {
  const skipped: ConfigIssue[] = [];
  const lines = text.split('\n');
  for (;;) {
    try {
      const kept = lines.join('\n');
      const raw = parse(kept) as Record<string, unknown>;
      const lineOf = lineFinder(kept);
      const tools = knownTools(running ?? raw);
      const unguarded = [...checkRules(raw, kept, lineOf, tools), ...checkHookMatches(raw.hooks, tools, lineOf, true)];
      return { raw, skipped: [...skipped, ...unguarded, ...checkServerVariables(raw, kept)] };
    } catch (e) {
      if (!(e instanceof TomlError)) throw e;
      const at = e.line - 1;
      const name = SHELL_LINE.exec(lines[at] ?? '')?.[1];
      if (!name) throw e;
      const table = lines.slice(0, at).findLast((l) => /^\s*\[/.test(l)) ?? '';
      const message = e.message.includes('trying to redefine')
        ? `\`${name}\` is already set above — skipped. Keep one of them.`
        : shellLineMessage(name, table);
      skipped.push({ path: `line ${at + 1}`, message });
      // Emptied, not removed, so the parser goes on counting lines as the file does.
      lines[at] = '';
    }
  }
}

/** What to do about a skipped shell-style line that sets `name`, under the table header `table`. Never its value. */
function shellLineMessage(name: string, table: string): string {
  const skipped = `\`${name}=…\` is shell syntax, not TOML — skipped.`;
  // The server's own table or its env table: either way the variable is meant for the server. Whether that one has a
  // url isn't known yet, as the file is still being parsed.
  const server = /^\s*\[(mcp\.servers\.(?:"[^"]*"|'[^']*'|[\w-]+))(?:\.env)?\s*\]/.exec(table)?.[1];
  if (server) return `${skipped} ${serverEnvAdvice(name, server)} ${headerAdvice(name, server)}`;
  return `${skipped} ${exportAdvice(name)}`;
}

/**
 * Turn a host in any form Ollama itself accepts into a URL quail can call. OLLAMA_HOST is often `0.0.0.0` (the
 * address `ollama serve` listens on, not one to connect to) or `host:port` with no scheme, and a trailing `/`
 * doubles the slash in every API path. With no scheme and no port, Ollama's own port 11434 is assumed.
 */
export function normalizeHost(host: string): string {
  let h = host.trim();
  // A bare IPv6 address (two or more colons, no brackets) is all address: its last group is not a port.
  if (/^[0-9a-f]*:[0-9a-f:]*:[0-9a-f]*$/i.test(h)) h = `[${h}]`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(h)) h = `http://${/:\d+(\/|$)/.test(h) ? h : h.replace(/^([^/]*)/, '$1:11434')}`;
  try {
    const u = new URL(h);
    if (u.hostname === '0.0.0.0') u.hostname = '127.0.0.1';
    if (u.hostname === '[::]') u.hostname = '[::1]';
    h = u.toString();
  } catch {}
  return h.replace(/\/+$/, '');
}

/** The defaults, with the host taken from OLLAMA_HOST as it is now, read on every call rather than at import. */
function defaults(): Config {
  const config = structuredClone(DEFAULTS);
  if (process.env.OLLAMA_HOST) config.host = process.env.OLLAMA_HOST;
  return config;
}

/** The config quail runs with. Its providers become the ones requests go to. */
export function loadConfig(): Config {
  const config = readConfig(configPath());
  setProviders(config.providers);
  return config;
}

/** The text each config was read from, for currentIssues. */
const textOf = new WeakMap<Config, string>();

/** Config text parsed, without what can't be used, and everything that is wrong with it (parseConfigText for `running`). */
function checkedConfig(text: string, running?: Config): { raw: Record<string, unknown>; issues: ConfigIssue[] } {
  const { raw, skipped } = parseConfigText(text, running);
  return { raw, issues: [...skipped, ...validateConfig(raw, DEFAULTS as unknown as Record<string, unknown>)] };
}

/**
 * What is wrong with the config.toml that `config` came from, by the MCP servers there are now. A rule or a hook names
 * their tools, so whether it is a mistake changes with them, while the rules stay as they were read.
 */
export function currentIssues(config: Config): ConfigIssue[] {
  const text = textOf.get(config);
  return text === undefined ? (config.configIssues ?? []) : checkedConfig(text, config).issues;
}

/**
 * Gives the running `config` the MCP servers config.toml has now, after the Extensions page changed them. Without it a
 * right rule for a tool of a new server was called a mistake until the app restarted (#523). The address of one that
 * is gone is kept, as an open conversation may still use it: localServicePorts keeps offline commands from it.
 */
export function followServers(config: Config): void {
  const { mcp } = readConfig(configPath());
  const urls = Object.values(config.mcp.servers).flatMap((server) => server.url ?? []);
  config.pastServerUrls = [...new Set([...(config.pastServerUrls ?? []), ...urls])];
  config.mcp = mcp;
}

/**
 * Take in what /tune saved to config.toml since this quail read it. Every quail shares one llama-server and one models
 * preset, so a quail that wrote the preset from memory would take back what another one set. The tables are changed in
 * place: copies of the config share them. Throws what readConfig does when the file can't be parsed.
 */
export function followTune(config: Pick<Config, 'local'> & Partial<Pick<Config, 'tune'>>): void {
  const path = configPath();
  if (!existsSync(path)) return;
  const { local, tune } = readConfig(path);
  config.local.ctxSize = local.ctxSize;
  config.local.batchSize = local.batchSize;
  if (config.tune) Object.assign(config.tune, tune);
}

/** The config the file at `path` gives, read without changing what this quail runs with. */
export function readConfig(path: string): Config {
  let config: Config;
  if (!existsSync(path)) config = defaults();
  else
    try {
      const text = readFileSync(path, 'utf8');
      const { raw, issues } = checkedConfig(text);
      config = merge(defaults(), raw);
      textOf.set(config, text);
      followCodeModel(config, raw);
      applyLocalProvider(config, raw);
      if (issues.length) config.configIssues = issues;
    } catch (e) {
      throw new Error(`Could not parse ${path}: ${explainTomlError((e as Error).message)}`);
    }
  if (config.profile) applyProfile(config);
  config.host = normalizeHost(config.host);
  return config;
}

/**
 * Work mode uses code mode's model unless `[models] work` is set: a config written before work mode existed (or
 * one that only names a hosted model for code, as the cloud engine's does) must not send work to the built-in
 * default, which may not exist there.
 */
function followCodeModel(config: Config, raw: Record<string, unknown>) {
  const own = isObj(raw.models) ? raw.models.work : undefined;
  if (typeof own !== 'string' || !own) config.models.work = config.models.code;
}

/**
 * The `local` provider follows `[local] port`, unless the user defined `[providers.local]`: then theirs is used as
 * written, not merged over the built-in one (whose `kind = "llama-server"` would otherwise stick to, say, an MLX
 * server).
 */
function applyLocalProvider(config: Config, raw: Record<string, unknown>) {
  const own = isObj(raw.providers) ? raw.providers.local : undefined;
  config.providers = {
    ...config.providers,
    local: isObj(own) ? (own as unknown as Provider) : localProvider(config.local.port),
  };
}

/**
 * Route the profile's base model to its pinned build and take context, keep-alive and reasoning replay from the
 * profile. Startup validation (cli) then checks the running server matches it.
 */
export function applyProfile(config: Config) {
  const p = loadProfile(config.profile);
  if (!p) {
    // Not fatal here: `quail profile use none` must still be able to load the config to fix it.
    config.profileError = `Profile "${config.profile}" not found (${profilePath(config.profile)}). ${missingProfileAdvice(config.profile, configPath())}`;
    return;
  }
  const target = p.backend === 'ollama' ? p.model : `${p.provider}/${p.model}`;
  const base = p.backend === 'ollama' ? p.base : (p.base ?? p.model);
  for (const k of Object.keys(config.models) as (keyof Config['models'])[])
    if (config.models[k] === base) config.models[k] = target;
  config.aliases = { ...config.aliases, [base]: target };
  config.context = { ...config.context, [target]: p.backend === 'ollama' ? p.numCtx : p.nCtx };
  if (p.keepAlive) config.keepAlive = { ...config.keepAlive, [target]: p.keepAlive };
  if (p.reasoning) config.reasoning = { replay: { ...config.reasoning.replay, [target]: p.reasoning } };
  if (p.backend === 'ollama') {
    if (p.host) config.host = p.host;
    config.pinned = [...(config.pinned ?? []), target];
  } else {
    config.providers = {
      ...config.providers,
      [p.provider]: { ...(config.providers[p.provider] ?? {}), kind: 'llama-server', baseUrl: p.url },
    };
  }
}

/**
 * num_ctx to send with a request for `model`. Always the same value for a given model — on Ollama a different
 * num_ctx reloads the model and throws away its KV cache — and nothing at all when an active profile pins it in
 * the model's Modelfile.
 */
export const requestCtx = (c: Config, model: string): number | undefined =>
  c.pinned?.includes(model) ? undefined : numCtx(c, model);
/** The model a request should really go to (an active profile routes its base model to the pinned build). */
export const routeModel = (c: Config, model: string) => c.aliases?.[model] ?? model;
/**
 * The model's context window: the one /tune set, which quail's llama-server runs it with, else its own `[context]`
 * entry, else the window a hosted model's provider reported (src/llm/remotecontext.ts), else the smaller window
 * quail's llama-server gives a model that runs without flash attention (src/models/local.ts), else
 * `[context].default`. Local models never get a provider's number.
 */
export const numCtx = (c: Config, model: string) =>
  tunedContextWindow(c, model) ??
  c.context[model] ??
  remoteContextLength(model) ??
  localContextWindow(c, model) ??
  c.context.default ??
  DEFAULTS.context.default;
export const reasoningReplay = (c: Config, model: string): 'preserve' | 'drop' =>
  c.reasoning?.replay?.[model] ?? c.reasoning?.replay?.default ?? DEFAULTS.reasoning.replay.default;
export const keepAlive = (c: Config, model: string) =>
  c.keepAlive[model] ?? c.keepAlive.default ?? DEFAULTS.keepAlive.default;

/**
 * The private data a model that isn't on this Mac may be sent: the `[share]` switches that are on, and always 'memory',
 * which every chat sends. A kind that has no switch is off: config.toml keeps a line quail doesn't know, such as
 * `messages = true`, and that is no yes to something the owner was never asked.
 */
export function sharedKinds(c: Config): DataKind[] {
  const switches: Partial<Record<DataKind, boolean>> = c.share;
  const isOn = (kind: DataKind) => Object.hasOwn(DEFAULTS.share, kind) && switches[kind] === true;
  return DATA_KINDS.filter((kind) => kind === 'memory' || isOn(kind));
}

/**
 * Whether `now` is in the assistant's quiet hours, by this Mac's clock. So on the night the clocks change they still end
 * at the time that is written there.
 */
export function quietAt(c: Config, now: number): boolean {
  const hours = readHours(c.assistant.quietHours) ?? readHours(DEFAULTS.assistant.quietHours);
  if (!hours) return false;
  const at = new Date(now);
  const minute = at.getHours() * 60 + at.getMinutes();
  const { from, until } = hours;
  return from <= until ? minute >= from && minute < until : minute >= from || minute < until;
}

/** When the summaries come: each time of the day once, in order, written as `8:00`. */
export const digestTimes = (c: Config): readonly string[] =>
  readTimes(c.assistant.digests) ?? readTimes(DEFAULTS.assistant.digests) ?? [];

export const CONFIG_TEMPLATE = `# quail configuration — every key is optional; defaults shown.

# host = "http://127.0.0.1:11434"
# userName = ""            # what the assistant calls you
# assistantName = "quail"
# autoApprove = false      # start code and work mode in auto mode (shift+tab toggles)
# autoApproveNetwork = true
# maxSteps = 30
# imageModel = "google/gemini-3.1-flash-image"   # the OpenRouter model for pictures not drawn here, see [images] (needs OPENROUTER_API_KEY)
# escalateAfter = 3        # failures before a turn turns to the heavy model (0 = never)
# escalation = "consult"   # consult (ask the heavy model for advice, then carry on) | handover (it takes the turn)
# grounding = "auto"       # off | auto (the model searches when it needs to) | always (search before every answer)
# checkpoints = true       # snapshot the project each code or work turn (/rewind)
# checkpointDays = 30      # delete checkpoints of projects untouched this long (0 = never)
# sandbox = true           # auto-mode commands can only write inside the project
# startOllama = true       # start "ollama serve" when Ollama is not running (bare model names like qwen3.5:4b)
# warmup = true            # load the model in the background at startup
# profile = ""            # performance profile pinning model build, template, num_ctx, KV cache (quail profile)
# telemetry = true         # per-request cache/prefill/decode stats in ~/.local/share/quail/telemetry (local only; /perf)
# telemetryDays = 90       # days of telemetry to keep (0 = forever)
# location = ""            # your town or address: weather, places near you, directions, "quail today" (empty = by IP address)
# statusLine = ""          # shell command; its first line shows in the status bar (session JSON on stdin)

[models]                      # "local/…" runs on the llama-server in [local]; a bare name like "qwen3.5:4b" on Ollama
# ask   = "local/ornith-35b-gguf"
# chat  = "local/ornith-35b-gguf"
# code  = "local/ornith-35b-gguf"
# work  = "local/ornith-35b-gguf"  # quail work: documents and research (left out, it follows code)
# heavy = "local/ornith-35b-gguf"  # /heavy and escalation (the same model: one model is in memory at a time)
# fast  = "local/ornith-35b-gguf"  # summaries, memories, grounding, ?? (a chat on another local model uses its own)
# embed = ""                  # semantic memory, off when empty (e.g. "embeddinggemma" after ollama pull embeddinggemma)
# agent = ""                  # subagents (empty = current model, avoids swapping models)
# assistant = ""              # the assistant's own work (empty = the chat model)

[local]                       # quail's own llama-server for local/… models (only this file can set it)
# models = "~/models"         # the GGUF folder: local/<name> is a file's name without .gguf, or its folder's name
# port = 8080                 # on 127.0.0.1
# args = ["-np", "1", "--jinja", "-ngl", "99"]   # extra llama-server arguments, for every model (-c or -fa here wins over quail's per-model choice)
# start = true                # start llama-server in the background when it isn't running (brew install llama.cpp)
# slotCache = true            # save each mode's prompt cache to disk so a new session skips re-reading it (keeps 4 files)

[local.ctxSize]               # a model's context window, by its name in the folder (/tune saves here; 8192 or more)
# "ornith-35b-gguf" = 65536

[local.batchSize]             # prompt tokens a model reads at a time: more is faster and takes more memory (64 to 2048)
# "ornith-35b-gguf" = 1024

[images]                      # pictures drawn on this Mac with stable-diffusion.cpp (only this file can set it)
# local = true                # false = draw through OpenRouter with imageModel; other systems always do
# server = "~/models-image/stable-diffusion.cpp/app/sd-server"
# model = "~/models-image/qwen-image-2.1-omni"   # the folder with the model's files (docs/guide/pictures.md)

[think]
# ask = false
# chat = false
# code = true
# work = true

[compaction]
# trigger = 0.78           # compact when the last request filled this share of the usable context
# target = 0.35            # … down to about this share (pinned facts + the latest turns)
# cooldownSteps = 4        # never twice within this many requests, unless above 95%

[thinking]
# policy = "router"        # think after user messages and failures, not after successful tool calls; "fixed" = always
#                          # routing is safe by default: quail detects and remembers models whose template re-reads
#                          # the prompt when thinking switches per step, and keeps thinking fixed for just those

[thinking.models]          # how much each model thinks: "off", "low", "medium" or "high" (/think saves here)
# "local/ornith-35b-gguf" = "high"
# "openrouter/anthropic/claude-sonnet-5.5" = "medium"

[tune.temperature]         # a local model's own sampling, in every mode (/tune saves here)
# "local/ornith-35b-gguf" = 0.6
# "gemma:4b" = 1

[tune.topP]                # 0 to 1; 1 turns it off
# "local/ornith-35b-gguf" = 0.95

[tune.topK]                # 0 to 1000; 0 turns it off
# "local/ornith-35b-gguf" = 20

[tune.minP]                # 0 to 1; 0 turns it off
# "local/ornith-35b-gguf" = 0.05

[tune.presencePenalty]     # -2 to 2; 0 turns it off
# "local/ornith-35b-gguf" = 0.5

[tune.repeatPenalty]       # 0.5 to 2; 1 turns it off
# "local/ornith-35b-gguf" = 1.05

[watchdog]
# requestSec = 300         # cancel a request that streams nothing for this long, retry once without thinking (0 = off)
#                          # a hosted provider that signals it is still busy gets three times as long
# maxTokens = 32768        # decode cap per request to a local model (0 = off), room for a long file in one reply;
#                          # the loop detector, not this cap, is what stops a reply that repeats itself. Hosted
#                          # models have none

[context]                      # num_ctx per model
# default = 131072
# "gpt-oss:20b" = 32768        # an Ollama model with a smaller window

[web]
# provider = "auto"   # auto | tinyfish (TINYFISH_API_KEY) | ollama (OLLAMA_API_KEY) | brave (BRAVE_API_KEY) | firecrawl (FIRECRAWL_API_KEY) | searxng | duckduckgo (no key) | none
#                     # auto picks the first that is set up, falling back to duckduckgo
# searxngUrl = "http://localhost:8080"
# origin = "https://quail.example"   # quail web: the address you open it at; passkeys only work there
# port = 4318                         # quail web: the port it listens on

[memory]
# capture = "auto"    # auto (remember facts about you as you talk; /memory undo) | ask (review when a chat ends) | off
# remote = ""         # your quail web address; set by quail remote login, and memory syncs with it

[assistant]                    # what quail does by itself (only this file can set it, and the three tables below)
# on = false                   # the main switch
# initiative = false           # tell you things and prepare them unasked
# quietHours = "22:00-7:30"    # when it keeps quiet (empty = never)
# digests = "8:00, 18:00"      # when the summaries come (empty = none)
# spendPerDay = 3.0            # dollars a day for its work on hosted models (0 to 100)
# noticeDetails = false        # notifications say what they are about
# phone = false                # show what waits for you on your phone, through quail on the web
# openAtLogin = false          # open Quail when you log in
# travelBy = "off"             # car, bike or foot: say when to leave, not only when a thing starts
# travelFrom = ""              # the address you leave from (empty = location, if that is an address)

[sources]                      # what the assistant may look at by itself
# calendar = false
# reminders = false
# mail = false

[share]                        # what may go to a model that isn't on this Mac
# calendar = true              # also into the words of a web search
# mail = false
# toolPictures = false        # pictures of web pages, mockups, 3D views and picture files (the screen tool's never go)

[mail]                         # your mail account, written by quail mail setup; the password is not here
# address = ""
# user = ""                    # what to sign in with (empty = the address)
# imap = ""                    # the server that receives, as host:port
# smtp = ""                    # the server that sends, as host:port
# trust = ""                   # the server whose word on who sent a mail counts

[ui]
# fullscreen = true   # take over the whole terminal (alternate screen); false = inline, transcript in scrollback
# mouse = false       # fullscreen: the wheel scrolls the transcript too (then hold Option/Shift to select text)
# notify = true       # working/idle in the terminal title; bell when a long turn ends
# notifyAfter = 20    # seconds a turn must take before the bell rings
# notifyStyle = "bell" # bell | system (macOS notification with the answer) | both
# links = "auto"       # clickable file paths: auto (known terminals) | on | off
# background = "auto"  # auto (ask the terminal) | dark | light: picks a readable palette
# preserveScrollback = true # inline mode: a resize keeps your earlier scrollback (false = wipe it, no repeated transcript)

[voice]                        # read answers aloud (/say toggles it)
# speak = false
# engine = "caramel"  # caramel (the Caramel-2 voice, made on this machine with MLX) | say (macOS say; also the fallback)
# name = "caramel-2-female" # caramel: caramel-2-female | caramel-2-male | say: say -v '?'
# tone = "normal"     # caramel: normal | thinking | happy | excited | serious | shout
# bestOf = 1          # caramel: takes to make and keep the cleanest of, 1–4 (1 is one take, about twice as fast)
# rate = 1            # say: words per minute (below 50 = the system rate)
# ttsModel = ""       # Caramel-2 repo folder (empty = ~/.local/share/quail/voice/caramel-2)
#                      # voice input: ctrl+t in the prompt records, ctrl+t or enter transcribes (brew install sox whisper-cpp)
# input = true         # false turns ctrl+t off
# recorder = "auto"    # auto | sox (rec) | ffmpeg
# whisper = ""         # whisper.cpp binary (empty = whisper-cli or whisper-cpp on PATH)
# model = ""           # ggml model file (empty = ~/.local/share/quail/voice/ggml-base.en.bin)
# language = "en"      # spoken language, or "auto" with a multilingual model such as ggml-base.bin
# maxSeconds = 60      # recording stops itself after this long

# MCP servers, run as a command (stdio) or reached at a url (streamable HTTP). Their tools are reachable as
# <server>_<tool>; they ask before running unless the server marks them read-only or you set trust = true. The
# model reads their resources with list_resources and read_resource, and their prompts are the commands
# /<server>:<prompt>. /mcp lists them all.
# [mcp.servers.fs]
# command = "npx"
# args = ["-y", "@modelcontextprotocol/server-filesystem", "/Users/you/notes"]
# env = { }
# trust = false
# startup_timeout = 10         # seconds to answer the start-up handshake (raise it for a slow first npx download)
# sandbox = false              # Mac: let it read quail's own files and your mail; needed to start a browser
# permissions = "quail"        # Mac: give it the permissions macOS gave quail, such as your calendar or screen
# [mcp.servers.remote]         # or a streamable-HTTP server
# url = "https://example.com/mcp"
# headers = { Authorization = "Bearer $REMOTE_MCP_TOKEN" }   # $NAME is read from the environment

[permissions]                  # deny > ask > allow; also per project in .quail/settings.toml
# allow = ["run_command(npm test*)", "edit_file(src/**)"]
# deny  = ["run_command(git push*)", "read_file(.env*)"]
# ask   = ["write_file"]
# askNetworkAfterSecrets = true  # after a secret is read, network calls ask first, even in auto mode

[checks]                       # code mode; also per project in .quail/settings.toml
# afterEdit = "npx tsc --noEmit"   # after every edit; failures are shown to the model
# verify = "npm test"              # before finishing a turn that changed files
# maxRounds = 3
# auto = "build"                   # no verify set: detect the build ("build"), build + tests ("test"), or "off"
# lspDiagnostics = true            # check each edited file with its language server right after the edit
# finishGate = false               # once a turn that edited files, check the work against the task before finishing
# continueOnAnnounce = false       # a reply that ends "Let me …" without a tool call is sent back to do it (twice a turn)
# stuckNudge = false               # tests fail again after edits to the same file: ask for the cause before editing (once a turn)
# tryIt = false                    # once a turn that edited UI files, run what was built and use it before finishing

[tools]
# surface = "core"                 # core tools up front + tool_search/call_tool for the rest; "all" declares every tool
# maxOutputTokens = 4000           # per tool result; longer output is cut head+tail and saved to a scratch file

[edits]
# maxRewriteLines = 40             # write_file may not overwrite an existing file longer than this (0 = no limit)

[prompts]
# style = "auto"                   # code mode's rules: "checklist" (small local models), "prose" (hosted), or "auto"

[lsp]                              # language servers are auto-detected; override per extension or server id
# cs = "csharp-ls"                 # C#: Roslyn diagnostics from a resident server (dotnet tool install -g csharp-ls)
# ts = "typescript-language-server --stdio"
# py = "off"

[apiDocs]                          # exact API reference for libraries the model can't know (api_docs tool)
# paths = ["C:/Program Files/SOLIDWORKS Corp/SOLIDWORKS/api/redist"]   # .NET XML doc files, .json/.jsonl, .md
# auto = true                      # inject docs for API names mentioned in your message or in compiler errors

# Hosted models: set a model to "<provider>/<model>" anywhere above (or /model, -m).
# Keys come from the environment by default: OPENROUTER_API_KEY, NOUS_API_KEY, NVIDIA_API_KEY.
# [providers.openrouter]           # https://openrouter.ai/keys
# baseUrl = "https://openrouter.ai/api/v1"
# apiKeyEnv = "OPENROUTER_API_KEY"
# models = ["nousresearch/hermes-4-405b"]   # shown in /model
# [providers.nous]                 # Nous Portal — https://portal.nousresearch.com
# baseUrl = "https://inference-api.nousresearch.com/v1"
# apiKeyEnv = "NOUS_API_KEY"
# models = ["Hermes-4-405B", "Hermes-4-70B"]
# [providers.nvidia]               # NVIDIA NIM — https://build.nvidia.com/settings/api-keys (free quota)
# baseUrl = "https://integrate.api.nvidia.com/v1"
# apiKeyEnv = "NVIDIA_API_KEY"
# models = ["nvidia/nemotron-3.5-bolt-e4b"]   # use as nvidia/nvidia/nemotron-3.5-bolt-e4b
# [providers.mlx]                  # any other OpenAI-compatible server: MLX, vLLM, LM Studio… (use as mlx/<model>)
# baseUrl = "http://localhost:8081/v1"
# body = { cache_prompt = true }   # extra request fields
# start = ["~/llama.cpp/build/bin/llama-server", "-m", "~/models/x.gguf", "--port", "8081"]  # quail starts it when it's down
# [providers.local]                # your own server in place of quail's [local] one (quail won't start it)
# kind = "llama-server"
# baseUrl = "http://gpu-box.lan:8080/v1"
# [context]                        # hosted models take their window from the provider; an entry here overrides it
# "openrouter/nousresearch/hermes-4-405b" = 131072

# [[hooks]]                    # PreToolUse | PostToolUse | UserPromptSubmit | Stop
# event = "PostToolUse"
# match = "edit_file|write_file"
# command = "npx prettier --write \\"$QUAIL_FILE\\""
# [[hooks]]
# event = "PreToolUse"
# match = "run_command"
# command = "./scripts/guard.sh"
# failClosed = true            # PreToolUse only: block the call if the hook crashes or times out
`;

export function ensureConfigFile(): string {
  const path = configPath();
  if (!existsSync(path)) writePrivateFile(path, CONFIG_TEMPLATE);
  return path;
}

export function readPersona(): string {
  try {
    return readFileSync(personaPath(), 'utf8').trim();
  } catch {
    return '';
  }
}
