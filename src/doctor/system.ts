import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import type { Config } from '../config';
import { searchProvider } from '../tools/web';
import type { Check } from './check';

/* Checks on the machine around quail: git, the macOS sandbox, web search and the terminal. */

/** The first line of `cmd --version`, or undefined when it isn't installed. */
function has(cmd: string, args: string[] = ['--version']): string | undefined {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 })
      .trim()
      .split('\n')[0];
  } catch {
    return undefined;
  }
}

/** git, which checkpoints, /rewind, /diff and worktrees need. */
export function gitCheck(): Check {
  const git = has('git');
  return git
    ? { name: 'git', status: 'ok', detail: git }
    : {
        name: 'git',
        status: 'warn',
        detail: 'not found — checkpoints, /rewind, /diff and worktrees need it',
        fix: 'Install git (`xcode-select --install`)',
      };
}

/** With `sandbox` on, whether sandbox-exec is there to confine auto-approved commands. Empty when it's off. */
export function sandboxChecks(config: Config): Check[] {
  if (!config.sandbox) return [];
  const sandbox = process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec');
  return [
    sandbox
      ? {
          name: 'Sandbox',
          status: 'ok',
          detail: 'sandbox-exec: auto-approved commands can only write inside the project',
        }
      : {
          name: 'Sandbox',
          status: 'warn',
          detail: 'not available on this system — auto mode runs commands unsandboxed',
          fix: 'Set sandbox = false to silence this, and prefer ask-first mode',
        },
  ];
}

/** Which web search provider the search tool uses. */
export function webSearchCheck(config: Config): Check {
  const web = searchProvider(config);
  return {
    name: 'Web search',
    status: 'ok',
    detail: web
      ? `${web}${web === 'duckduckgo' ? ' (no key needed; `quail setup search` for better results)' : ''}`
      : 'off',
  };
}

/** Whether stdout is a terminal the interactive app can draw in, and how it is set up to draw. */
export function terminalCheck(config: Config, tty: { isTTY?: boolean; columns?: number }): Check {
  return tty.isTTY
    ? {
        name: 'Terminal',
        status: 'ok',
        detail: `${process.env.TERM_PROGRAM ?? process.env.TERM ?? 'unknown'} · ${tty.columns ?? '?'} columns${config.ui.fullscreen ? ` · fullscreen${config.ui.mouse ? ' + mouse wheel' : ' (option+↑↓ scrolls)'}` : ' · inline'}`,
      }
    : {
        name: 'Terminal',
        status: 'warn',
        detail: 'stdout is not a terminal — the interactive app needs one (scripts can use -p)',
      };
}
