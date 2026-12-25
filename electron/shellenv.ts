import { spawn } from 'node:child_process';

/**
 * The owner's login-shell environment for the desktop app. An app opened from Finder gets a minimal environment, but
 * quail reads provider keys, MCP `$NAME` references and PATH from it, so the app asks the login shell once at startup.
 * No import from the `electron` package: this stays testable under plain Node.
 */

/** Brackets the JSON in the shell's output; rc files may print anything else around it. */
export const ENV_MARKER = '__QUAIL_ENV__';

const SHELL_TIMEOUT_MS = 5000;

/** Single-quotes a string for a POSIX shell. */
export function shellQuote(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

/**
 * The command run as `$SHELL -ilc <script>`. It runs the app's own binary as plain Node (ELECTRON_RUN_AS_NODE) so the
 * environment comes out as JSON: values with newlines or `=` survive, which `env` output can't promise.
 */
export function shellEnvScript(execPath: string): string {
  const program = `process.stdout.write(${JSON.stringify(ENV_MARKER)}+JSON.stringify(process.env)+${JSON.stringify(ENV_MARKER)})`;
  return `ELECTRON_RUN_AS_NODE=1 ${shellQuote(execPath)} -e ${shellQuote(program)}`;
}

/** The JSON between the first pair of markers, without ELECTRON_RUN_AS_NODE; undefined when it isn't there or isn't a string map. */
export function parseShellEnv(stdout: string): Record<string, string> | undefined {
  const start = stdout.indexOf(ENV_MARKER);
  if (start < 0) return undefined;
  const from = start + ENV_MARKER.length;
  const end = stdout.indexOf(ENV_MARKER, from);
  if (end < 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout.slice(from, end));
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value === 'string' && key !== 'ELECTRON_RUN_AS_NODE') env[key] = value;
  }
  return env;
}

/**
 * Gives `env` a UTF-8 LANG when it names no locale at all (no LC_ALL, LC_CTYPE or LANG), as Terminal.app does. An app
 * opened from Finder has none, and the login shell adds one only if the owner's rc files do; without it commands run
 * in the C locale and show non-ASCII names as "??". A locale the owner set is left alone.
 */
export function withUtf8Locale(env: Record<string, string>): Record<string, string> {
  if (env.LC_ALL || env.LC_CTYPE || env.LANG) return env;
  return { ...env, LANG: 'en_US.UTF-8' };
}

/**
 * What the app uses when the login shell can't be read: `base` with the usual tool folders on PATH and a UTF-8
 * LANG. QUAIL_DESKTOP_ENV=fallback is how the Health page learns about it.
 */
export function fallbackEnv(base: Record<string, string | undefined>, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined) env[key] = value;
  const existing = (env.PATH ?? '').split(':').filter(Boolean);
  const added = ['/opt/homebrew/bin', '/usr/local/bin', `${home}/.local/bin`].filter((p) => !existing.includes(p));
  env.PATH = [...added, ...existing].join(':');
  env.LANG ||= 'en_US.UTF-8';
  env.QUAIL_DESKTOP_ENV = 'fallback';
  return env;
}

/** How long after the shell exits its last output is waited for: the pipe may still hold bytes the exit outran. */
const DRAIN_MS = 200;

/**
 * Runs the shell and returns its stdout once the environment block is complete or the shell has exited, whichever
 * comes first. It does not wait for the pipe to close: an rc file that starts a background program (`agent &`) leaves
 * that program holding stdout open long after the shell answered. A shell that never answers is killed when the
 * timeout passes, so a hung rc file leaves nothing behind.
 */
function runShell(shell: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(shell, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    let settled = false;
    const finish = (done: () => void) => {
      if (settled) return;
      settled = true;
      child.stdout.destroy();
      done();
    };
    // Not cleared by an early answer: a shell that printed its block and then hangs (zshexit) is still killed.
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(() => reject(new Error('the shell timed out')));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (parseShellEnv(stdout)) finish(() => resolve(stdout));
    });
    child.on('error', (e) => finish(() => reject(e)));
    killer.unref();
    child.on('exit', () => {
      clearTimeout(killer);
      setTimeout(() => finish(() => resolve(stdout)), DRAIN_MS);
    });
  });
}

/**
 * Reads the owner's login-shell environment. Any failure, timeout (5 seconds) or unparsable output gives
 * `fallbackEnv`, with `source` saying which one the caller got.
 */
export async function loginShellEnv(o: {
  shell?: string;
  execPath: string;
  home: string;
  base: Record<string, string | undefined>;
  timeoutMs?: number;
  run?: (shell: string, args: string[], timeoutMs: number) => Promise<string>;
}): Promise<{ env: Record<string, string>; source: 'shell' | 'fallback' }> {
  const timeoutMs = o.timeoutMs ?? SHELL_TIMEOUT_MS;
  const run = o.run ?? runShell;
  const fallback = { env: fallbackEnv(o.base, o.home), source: 'fallback' as const };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    const stdout = await Promise.race([
      run(o.shell ?? '/bin/zsh', ['-ilc', shellEnvScript(o.execPath)], timeoutMs),
      timedOut,
    ]);
    const env = stdout === undefined ? undefined : parseShellEnv(stdout);
    return env ? { env: withUtf8Locale(env), source: 'shell' } : fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}
