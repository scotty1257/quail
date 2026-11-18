import { spawn } from 'node:child_process';
import { z } from 'zod';
import { defineTool, truncate } from './registry';

/** Read-only commands that run without asking (only when the whole command line is simple). */
const SAFE = /^(ls|pwd|cat|head|tail|wc|echo|which|whoami|date|env|printenv|file|tree|du|df|uname|rg|grep|find|stat|git (status|diff|log|show|branch|remote -v|rev-parse|ls-files|blame)|node -v|node --version|npm (ls|-v|--version|view)|python3? --version|uv --version|ollama (list|ps|show))\b/;
const UNSAFE_SYNTAX = /[;&|`$<>]|\bfind\b.*-(exec|delete)/;

/** Patterns that always need a human, even in auto mode. */
const DANGEROUS: [RegExp, string][] = [
  [/\brm\s+(-\w*[rf]\w*\s+)+/, 'recursive/forced delete'],
  [/\bsudo\b/, 'sudo'],
  [/\bgit\s+(push|reset\s+--hard|clean\s+-\w*f|checkout\s+--\s|branch\s+-D|rebase)/, 'destructive or outward git command'],
  [/\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, 'pipes a download into a shell'],
  [/\b(mkfs|dd\s+if=|shutdown|reboot|launchctl|diskutil)\b/, 'system-level command'],
  [/\bchmod\s+-R\b|\bchown\b/, 'permission change'],
  [/\b(npm|pnpm|yarn)\s+publish\b/, 'publishes a package'],
  [/>\s*\/(etc|usr|System|Library)\//, 'writes to a system path'],
  [/\bkill(all)?\b/, 'kills processes'],
];

export function classifyCommand(cmd: string): { safe: boolean; danger?: string } {
  const c = cmd.trim();
  for (const [re, why] of DANGEROUS) if (re.test(c)) return { safe: false, danger: why };
  return { safe: SAFE.test(c) && !UNSAFE_SYNTAX.test(c) };
}

export const runCommandTool = defineTool({
  name: 'run_command',
  description: 'Run a shell command in the working directory and return its output. Use for tests, builds, git, and installing deps.',
  schema: z.object({
    command: z.string().describe('The shell command'),
    timeout_sec: z.number().optional().describe('Timeout in seconds (default 120)'),
  }),
  risk: (a) => (classifyCommand(a.command).safe ? 'safe' : 'exec'),
  alwaysAsk: (a) => classifyCommand(a.command).danger,
  label: (a) => a.command,
  run({ command, timeout_sec = 120 }, ctx) {
    return new Promise((resolve) => {
      const child = spawn(process.env.SHELL || '/bin/bash', ['-c', command], {
        cwd: ctx.cwd,
        detached: true,
        env: { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1', PAGER: 'cat', GIT_PAGER: 'cat' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let killedFor = '';
      const onData = (d: Buffer) => {
        out += d.toString();
        if (out.length > 2_000_000) out = out.slice(-1_000_000);
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      const kill = (why: string) => {
        killedFor = why;
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {}
      };
      const timer = setTimeout(() => kill(`timed out after ${timeout_sec}s`), timeout_sec * 1000);
      const onAbort = () => kill('interrupted');
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ output: `Failed to start: ${e.message}`, isError: true });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        const body = truncate(out.trim(), 12000) || '(no output)';
        const status = killedFor ? `[${killedFor}]` : `[exit ${code}]`;
        const lines = out.trim() ? out.trim().split('\n').length : 0;
        resolve({
          output: `${body}\n${status}`,
          isError: !!killedFor || code !== 0,
          summary: `${killedFor || `exit ${code}`} · ${lines} lines`,
          display: out.trim() ? out.trim().split('\n').slice(-8).join('\n') : undefined,
        });
      });
    });
  },
});
