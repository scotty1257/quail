import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parse } from 'smol-toml';
import { type Checks, type Config, DATA_DIR, type Hook, type HookEvent } from './config';
import { resolvePath } from './tools/fs';
import { canSandbox, sandboxProfile, stopProcessGroup } from './tools/shell';
import { parseShellLine } from './tools/shellwords';

/**
 * Effective per-project settings: the user's config plus the project's `.quail/settings.toml`,
 * plus rules the user saved from approval prompts ("always allow … in this project").
 *
 * A project file can run commands (hooks, checks) and loosen permissions (allow rules), so those
 * parts only apply once the user trusts that exact file content (/trust). Its deny and ask rules
 * only make quail more careful and always apply.
 */
export interface Rules {
  allow: string[];
  deny: string[];
  ask: string[];
}

export interface Settings {
  rules: Rules;
  hooks: Hook[];
  checks: Checks;
  /** The project wants trust-requiring things (settings, command shell) that stay off until /trust: what and why. */
  untrusted?: string;
  /** The user trusted this project directory with its settings and command files as they are now (/trust). */
  trusted: boolean;
  projectFile?: string;
  key: string;
}

const dataDir = () => process.env.QUAIL_DATA_DIR || DATA_DIR;
const TRUST_PATH = () => join(dataDir(), 'trusted.json');
const SAVED_RULES_PATH = () => join(dataDir(), 'permissions.json');

function readJson<T>(p: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
function writeJson(p: string, v: unknown) {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(v, null, 2));
}

/** A stable key for the project: the main repository root, so worktrees share saved rules. */
export function projectKey(cwd: string): string {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (common) return common.endsWith('/.git') ? dirname(common) : common;
  } catch {}
  return cwd;
}

const hash = (s: string) => createHash('sha256').update(s).digest('hex');

export function projectSettingsPath(cwd: string) {
  return join(cwd, '.quail', 'settings.toml');
}

// ── trust ───────────────────────────────────────────────────────────────────

const SETTINGS_FILE = '.quail/settings.toml';
/** Hashes kept per project directory, so switching between a few versions (branches) doesn't ask every time. */
const MAX_TRUSTED = 20;

/** A file whose exact content /trust vouches for, by its path in the project (`.quail/settings.toml`). */
export interface TrustFile {
  path: string;
  text: string;
}

function readText(p: string): string | undefined {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
}

/**
 * What /trust covers in `cwd`, as it is on disk now: `.quail/settings.toml` and every project command file with a
 * shell expansion (`` !`…` ``). Changing, adding or removing any of them changes the hash, so it needs /trust again.
 */
export function trustFiles(cwd: string): TrustFile[] {
  const files: TrustFile[] = [];
  const settings = readText(projectSettingsPath(cwd));
  if (settings !== undefined) files.push({ path: SETTINGS_FILE, text: settings });
  let names: string[] = [];
  try {
    names = readdirSync(join(cwd, '.quail', 'commands'))
      .filter((f) => f.endsWith('.md'))
      .sort();
  } catch {}
  for (const name of names) {
    const text = readText(join(cwd, '.quail', 'commands', name));
    if (text?.includes('!`')) files.push({ path: `.quail/commands/${name}`, text });
  }
  return files;
}

const trustHash = (files: TrustFile[]) => hash(JSON.stringify(files.map((f) => [f.path, f.text])));

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Where trust for `cwd` is recorded: the real path of the main repository root (so quail's worktrees share it) plus
 * cwd's place inside the repository, or cwd's real path outside git. A copy of the project anywhere else, such as a
 * fork with a byte-identical settings.toml, gets its own key and needs its own /trust.
 */
function trustKey(cwd: string): string {
  try {
    const [common, prefix = ''] = execFileSync(
      'git',
      ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-prefix'],
      { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 },
    ).split('\n');
    if (common) return resolve(realPath(common.endsWith('/.git') ? dirname(common) : common), prefix);
  } catch {}
  return realPath(cwd);
}

/**
 * trusted.json: per project directory (see trustKey), the hashes of the trust files the user trusted. The first
 * format, one global list of settings.toml hashes, isn't tied to a project, so it reads as nothing trusted.
 */
function readTrust(): Record<string, string[]> {
  const raw = readJson<unknown>(TRUST_PATH(), undefined);
  const projects = isRecord(raw) && raw.version === 2 && isRecord(raw.projects) ? raw.projects : {};
  return Object.fromEntries(Object.entries(projects).map(([k, v]) => [k, strs(v)]));
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Whether the user trusted this project directory with exactly these files (default: as they are on disk now). */
export function isProjectTrusted(cwd: string, files: TrustFile[] = trustFiles(cwd)): boolean {
  return readTrust()[trustKey(cwd)]?.includes(trustHash(files)) ?? false;
}

/**
 * Trust this project directory as it is now (/trust, `quail trust`): its settings.toml, the shell in its commands,
 * and its own language servers. Returns the files the trust covers.
 */
export function trustProject(cwd: string): string[] {
  const files = trustFiles(cwd);
  const projects = readTrust();
  const key = trustKey(cwd);
  const h = trustHash(files);
  projects[key] = [...(projects[key] ?? []).filter((x) => x !== h), h].slice(-MAX_TRUSTED);
  writeJson(TRUST_PATH(), { version: 2, projects });
  return files.map((f) => f.path);
}

/** What /trust and `quail trust` say they turned on. */
export function trustedSummary(files: string[]): string {
  if (!files.length)
    return 'Trusted this project: quail can start its own language servers (node_modules/.bin). It has no .quail/settings.toml or project commands that run shell.';
  return `Trusted ${files.join(', ')} as they are now: hooks, checks, allow rules and command shell are on until one of them changes, and quail can start the project's own language servers (node_modules/.bin).`;
}

/** Whether a project settings file has parts that run commands or loosen permissions. */
function wantsTrust(proj: Record<string, unknown>): boolean {
  const perms = (proj.permissions ?? {}) as Record<string, unknown>;
  const checks = (proj.checks ?? {}) as Partial<Checks>;
  return (
    strs(perms.allow).length > 0 ||
    (Array.isArray(proj.hooks) && proj.hooks.length > 0) ||
    !!checks.afterEdit ||
    !!checks.verify
  );
}

export function savedRules(key: string): string[] {
  return readJson<Record<string, string[]>>(SAVED_RULES_PATH(), {})[key] ?? [];
}

export function saveRule(key: string, rule: string) {
  const all = readJson<Record<string, string[]>>(SAVED_RULES_PATH(), {});
  const list = all[key] ?? [];
  if (!list.includes(rule)) all[key] = [...list, rule];
  writeJson(SAVED_RULES_PATH(), all);
}

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export function loadSettings(config: Config, cwd: string, extra: Partial<Rules> = {}): Settings {
  const key = projectKey(cwd);
  const rules: Rules = {
    allow: [...config.permissions.allow, ...savedRules(key), ...(extra.allow ?? [])],
    deny: [...config.permissions.deny, ...(extra.deny ?? [])],
    ask: [...config.permissions.ask, ...(extra.ask ?? [])],
  };
  const hooks = [...config.hooks];
  const checks = { ...config.checks };
  // Settings and commands are read once, here: what is trusted is exactly what applies.
  const files = trustFiles(cwd);
  const trusted = isProjectTrusted(cwd, files);
  const out: Settings = { rules, hooks, checks, key, trusted };
  const needsTrust: string[] = [];
  const shell = files.filter((f) => f.path !== SETTINGS_FILE).map((f) => f.path);
  if (shell.length) needsTrust.push(`${shell.join(', ')} ${shell.length === 1 ? 'runs' : 'run'} shell commands`);
  const untrusted = () => {
    if (!trusted && needsTrust.length)
      out.untrusted = `${needsTrust.join(', and ')}: they stay off until you trust this project: /trust, or \`quail trust\` in a shell`;
    return out;
  };

  const text = files.find((f) => f.path === SETTINGS_FILE)?.text;
  if (text === undefined) return untrusted();
  const p = projectSettingsPath(cwd);
  out.projectFile = p;
  let proj: Record<string, unknown>;
  try {
    proj = parse(text) as Record<string, unknown>;
  } catch (e) {
    out.untrusted = `couldn't parse ${p}: ${(e as Error).message}`;
    return out;
  }
  const perms = (proj.permissions ?? {}) as Record<string, unknown>;
  rules.deny.push(...strs(perms.deny));
  rules.ask.push(...strs(perms.ask));

  const projChecks = (proj.checks ?? {}) as Partial<Checks>;
  const projHooks = (Array.isArray(proj.hooks) ? proj.hooks : []) as Hook[];
  if (!wantsTrust(proj)) return untrusted();
  if (!trusted) {
    needsTrust.unshift('.quail/settings.toml has hooks, checks or allow rules');
    return untrusted();
  }
  rules.allow.push(...strs(perms.allow));
  hooks.push(...projHooks.filter((h) => h && typeof h.command === 'string' && typeof h.event === 'string'));
  if (typeof projChecks.afterEdit === 'string') checks.afterEdit = projChecks.afterEdit;
  if (typeof projChecks.verify === 'string') checks.verify = projChecks.verify;
  if (typeof projChecks.maxRounds === 'number') checks.maxRounds = projChecks.maxRounds;
  return out;
}

// ── permission rules ────────────────────────────────────────────────────────

/** What a rule's pattern is matched against for each tool. */
export function ruleSubject(tool: string, args: Record<string, unknown>, cwd: string): string | undefined {
  if (typeof args.path === 'string') {
    const r = relative(cwd, resolvePath(cwd, args.path));
    return r || '.';
  }
  if (tool === 'run_command') return String(args.command ?? '');
  if (tool === 'fetch_url') return String(args.url ?? '');
  if (tool === 'web_search') return String(args.query ?? '');
  if (tool === 'task') return String(args.agent ?? 'explore');
  return undefined;
}

function globToRegex(glob: string, paths: boolean): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:/)?';
        }
      } else re += paths ? '[^/]*' : '.*';
    } else if (ch === '?') re += paths ? '[^/]' : '.';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

export function parseRule(rule: string): { tool: string; pattern?: string } | undefined {
  const m = rule.trim().match(/^([\w*-]+)(?:\((.*)\))?$/s);
  return m ? { tool: m[1], pattern: m[2]?.trim() } : undefined;
}

function matchOne(rule: string, tool: string, subject: string | undefined): boolean {
  const r = parseRule(rule);
  if (!r) return false;
  if (r.tool !== '*' && r.tool !== tool) return false;
  if (!r.pattern || r.pattern === '*' || r.pattern === '**') return true;
  if (subject === undefined) return false;
  if (tool === 'run_command') return commandGlob(r.pattern).test(subject);
  return globToRegex(r.pattern, tool !== 'web_search' && tool !== 'fetch_url').test(subject);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A run_command pattern: `*` matches anything (newlines too), `?` one character, and `\` makes the next `*`,
 * `?` or `\` literal, so an exact rule can hold those characters (see escapeGlob).
 */
function commandGlob(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    const next = glob[i + 1];
    if (ch === '\\' && (next === '*' || next === '?' || next === '\\')) re += escapeRegExp(glob[++i]);
    else if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else re += escapeRegExp(ch);
  }
  return new RegExp(`^${re}$`, 's');
}

const escapeGlob = (s: string) => s.replace(/[\\*?]/g, '\\$&');

export type Decision = 'allow' | 'deny' | 'ask' | undefined;

export function decide(rules: Rules, tool: string, args: Record<string, unknown>, cwd: string): Decision {
  const subject = ruleSubject(tool, args, cwd);
  if (tool === 'run_command') return decideCommand(rules, subject ?? '');
  const any = (list: string[]) => list.some((r) => matchOne(r, tool, subject));
  if (any(rules.deny)) return 'deny';
  if (any(rules.ask)) return 'ask';
  if (any(rules.allow)) return 'allow';
  return undefined;
}

/**
 * Deny and ask rules match the whole line or any command in it: nested ones (`$(…)`, `sh -c`, groups) and
 * unwrapped ones (`sudo FOO=1 /bin/rm x` is also `rm x`), so a deny rule `X*` catches X however it's hidden.
 * An allow rule has to cover every statement, and never covers a line the reader can't see through. When the
 * program is a variable, any deny or ask rule makes the line ask.
 */
function decideCommand(rules: Rules, command: string): Decision {
  const line = parseShellLine(command);
  const matchesLine = (rule: string) => line.texts.some((text) => matchOne(rule, 'run_command', text));
  if (rules.deny.some(matchesLine)) return 'deny';
  // `c=rm; $c x`: the program is a variable, so no deny or ask rule can be ruled out.
  const forRunCommand = (rule: string) => ['run_command', '*'].includes(parseRule(rule)?.tool ?? '');
  const programUnknown = line.commands.some((c) => c.unresolved && /[$`]/.test(c.argv[0]));
  if (programUnknown && [...rules.deny, ...rules.ask].some(forRunCommand)) return 'ask';
  if (rules.ask.some(matchesLine)) return 'ask';
  const allowed = (raw: string) => rules.allow.some((rule) => matchOne(rule, 'run_command', raw));
  if (!line.opaque && line.statements.length > 0 && line.statements.every((s) => allowed(s.raw))) return 'allow';
  return undefined;
}

/**
 * Tools whose second word is a subcommand, so "always allow" can offer `tool sub*` (`npm test*`). Each lists
 * the subcommands that run whatever program or file comes next (`npm exec`, `uv run`): those get an exact rule.
 */
const SUBCOMMAND_TOOLS = new Map<string, string[]>([
  ['npm', ['exec', 'x']],
  ['pnpm', ['exec', 'dlx']],
  ['yarn', ['exec', 'dlx']],
  ['bun', ['run', 'x']],
  ['deno', ['run', 'eval', 'x']],
  ['cargo', []],
  ['go', ['run']],
  ['git', []],
  ['make', []],
  ['uv', ['run', 'tool']],
  ['poetry', ['run']],
  ['swift', ['run']],
  ['dotnet', ['run', 'exec']],
]);

/**
 * The rule "always allow … in this project" offers for a command: `tool sub*` for a subcommand of a known
 * tool, otherwise the exact command. Never a bare `prog*`, which would allow all of `rm*` or `node*`.
 */
function suggestCommandRule(command: string): string | undefined {
  const line = parseShellLine(command);
  if (line.opaque || line.statements.length !== 1) return undefined;
  const [{ argv, raw }] = line.statements;
  const [program, sub] = argv;
  const runners = SUBCOMMAND_TOOLS.get(program);
  const subcommand =
    runners !== undefined &&
    sub !== undefined &&
    /^[a-z][a-z0-9-]*$/.test(sub) &&
    !runners.includes(sub) &&
    raw.startsWith(`${program} ${sub}`);
  return subcommand ? `run_command(${program} ${sub}*)` : `run_command(${escapeGlob(raw)})`;
}

/** A sensible rule to offer for "always allow this in the project". */
export function suggestRule(tool: string, args: Record<string, unknown>, cwd: string): string | undefined {
  const subject = ruleSubject(tool, args, cwd);
  if (tool === 'run_command') return suggestCommandRule(subject ?? '');
  if ((tool === 'edit_file' || tool === 'write_file') && subject) {
    if (subject.startsWith('..')) return undefined;
    const dir = dirname(subject);
    return `${tool}(${dir === '.' ? '**' : `${dir}/**`})`;
  }
  if (tool === 'fetch_url' && subject) {
    try {
      return `fetch_url(${new URL(subject).origin}/*)`;
    } catch {
      return undefined;
    }
  }
  return tool;
}

// ── hooks and checks ────────────────────────────────────────────────────────

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runShell(
  command: string,
  o: {
    cwd: string;
    input?: string;
    env?: Record<string, string>;
    timeoutSec?: number;
    signal?: AbortSignal;
    sandbox?: boolean;
    onOutput?: (chunk: string) => void;
  },
): Promise<ShellResult> {
  return new Promise((resolve) => {
    const shell = process.env.SHELL || '/bin/bash';
    const [bin, args] =
      o.sandbox && canSandbox
        ? ['/usr/bin/sandbox-exec', ['-p', sandboxProfile(o.cwd), shell, '-c', command]]
        : [shell, ['-c', command]];
    const child = spawn(bin, args, {
      cwd: o.cwd,
      detached: true,
      env: { ...process.env, CI: '1', NO_COLOR: '1', FORCE_COLOR: '0', PAGER: 'cat', ...o.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => {
      stdout = (stdout + d.toString()).slice(-400_000);
      o.onOutput?.(d.toString());
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString()).slice(-400_000);
      o.onOutput?.(d.toString());
    });
    // A hook or check that traps SIGTERM is SIGKILLed after the grace period, so a stop or timeout always ends it.
    const kill = () => {
      if (child.pid) stopProcessGroup(child.pid);
    };
    const ms = (o.timeoutSec ?? 60) * 1000;
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, ms);
    o.signal?.addEventListener('abort', kill, { once: true });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: e.message, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      o.signal?.removeEventListener('abort', kill);
      resolve({ code: timedOut ? 124 : (code ?? 1), stdout, stderr, timedOut });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(o.input ?? '');
  });
}

export interface HookOutcome {
  /** Exit code 2: the hook blocks the action; this is its message (stderr). */
  block?: string;
  /** Exit code 0 stdout, added to the context. */
  context: string[];
  /** Other failures, shown to the user only. */
  warnings: string[];
}

export async function runHooks(
  hooks: Hook[],
  event: HookEvent,
  payload: {
    cwd: string;
    sessionId: string;
    tool?: string;
    args?: Record<string, unknown>;
    result?: string;
    isError?: boolean;
    prompt?: string;
    signal?: AbortSignal;
  },
): Promise<HookOutcome> {
  const out: HookOutcome = { context: [], warnings: [] };
  const matching = hooks.filter((h) => {
    if (h.event !== event) return false;
    if (!h.match || !payload.tool) return true;
    try {
      return new RegExp(`^(?:${h.match})$`).test(payload.tool);
    } catch {
      return h.match === payload.tool;
    }
  });
  for (const h of matching) {
    const args = payload.args ?? {};
    const env: Record<string, string> = {
      QUAIL_EVENT: event,
      QUAIL_PROJECT_DIR: payload.cwd,
      QUAIL_SESSION_ID: payload.sessionId,
    };
    if (payload.tool) env.QUAIL_TOOL = payload.tool;
    if (typeof args.path === 'string') env.QUAIL_FILE = resolvePath(payload.cwd, args.path);
    if (typeof args.command === 'string') env.QUAIL_COMMAND = args.command;
    const input = JSON.stringify({
      event,
      session_id: payload.sessionId,
      cwd: payload.cwd,
      tool: payload.tool,
      args: payload.args,
      result: payload.result?.slice(0, 20000),
      is_error: payload.isError,
      prompt: payload.prompt,
    });
    const r = await runShell(h.command, {
      cwd: payload.cwd,
      input,
      env,
      timeoutSec: h.timeout ?? 60,
      signal: payload.signal,
    });
    if (r.code === 0) {
      if (r.stdout.trim()) out.context.push(r.stdout.trim().slice(0, 8000));
    } else if (r.code === 2) {
      out.block = (r.stderr.trim() || r.stdout.trim() || `blocked by hook: ${h.command}`).slice(0, 8000);
      break;
    } else
      out.warnings.push(
        `hook \`${h.command}\` ${r.timedOut ? 'timed out' : `exited ${r.code}`}${r.stderr.trim() ? `: ${r.stderr.trim().split('\n')[0]}` : ''}`,
      );
  }
  return out;
}

/** Run a check command; returns undefined when it passes. */
export async function runCheck(
  command: string,
  cwd: string,
  signal?: AbortSignal,
  timeoutSec = 300,
  sandbox = false,
): Promise<{ ok: boolean; output: string; code: number }> {
  const r = await runShell(command, { cwd, signal, timeoutSec, sandbox });
  const output = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim();
  return {
    ok: r.code === 0,
    output: r.timedOut ? `${output}\n[timed out after ${timeoutSec}s]` : output,
    code: r.code,
  };
}
