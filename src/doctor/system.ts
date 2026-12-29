import { execFileSync, type StdioOptions } from 'node:child_process';
import { accessSync, constants, existsSync, statfsSync } from 'node:fs';
import { advice, inTerminalPane, SERVER_CONFIG_FILE } from '../advice';
import type { Config } from '../config';
import { gitProgram } from '../git/program';
import { dataDir } from '../paths';
import { searchProvider } from '../tools/web';
import { type Surface, surface } from '../util/surface';
import { listPasskeys } from '../web/passkeys';
import type { Check } from './check';

/* Checks on the machine around quail: git, the macOS sandbox, web search and the terminal. */

/** The first line of `git --version` from the git that quail starts, or undefined when it finds none. */
function gitVersion(project: string): string | undefined {
  try {
    const stdio: StdioOptions = ['ignore', 'pipe', 'ignore'];
    return execFileSync(gitProgram(project), ['--version'], { encoding: 'utf8', stdio, timeout: 5000 })
      .trim()
      .split('\n')[0];
  } catch {
    return undefined;
  }
}

/** git, which checkpoints, /rewind, /diff and worktrees need. */
export function gitCheck(at = surface(), project = process.cwd()): Check {
  const git = gitVersion(project);
  return git
    ? { name: 'git', status: 'ok', detail: git }
    : {
        name: 'git',
        status: 'warn',
        detail: 'not found — checkpoints, /rewind, /diff and worktrees need it',
        fix: {
          terminal: 'Install git (`xcode-select --install`)',
          app: `Install git: run ${inTerminalPane('xcode-select --install')}`,
          web: 'Install git on the server',
        }[at],
      };
}

/** How to turn the sandbox off: a browser may not, so there it is done on the server. */
const SANDBOX_OFF: Record<Surface, string> = {
  terminal: 'Set sandbox = false',
  app: 'Turn off Sandbox auto-run commands in Settings ▸ Approvals',
  web: `Set sandbox = false in ${SERVER_CONFIG_FILE} and restart Quail`,
};

/** With `sandbox` on, whether sandbox-exec is there to confine auto-approved commands. Empty when it's off. */
export function sandboxChecks(config: Config, at = surface()): Check[] {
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
          fix: `${SANDBOX_OFF[at]} to silence this, and prefer ask-first mode`,
        },
  ];
}

/** Which web search provider the search tool uses. */
export function webSearchCheck(config: Config, at = surface()): Check {
  const web = searchProvider(config);
  const better = {
    terminal: '`quail setup search` for better results',
    app: 'a search key in Settings ▸ Keys gives better results',
    web: `${advice('searchSetup', 'web')} for better results`,
  }[at];
  return {
    name: 'Web search',
    status: 'ok',
    detail: web ? `${web}${web === 'duckduckgo' ? ` (no key needed; ${better})` : ''}` : 'off',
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

/** Below this much free space on the volume, sessions and memory may soon fail to save. */
const LOW_SPACE_BYTES = 200 * 1024 * 1024;

/**
 * The cloud engine's own checks (quail web on Fly.io): the volume quail writes to is writable and has room, the
 * browser's origin is set, and a passkey is registered so someone can sign in. The model is checked with the others.
 */
export function cloudChecks(config: Config): Check[] {
  return [volumeCheck(), originCheck(config), passkeysCheck()];
}

function volumeCheck(): Check {
  const dir = dataDir();
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    return { name: 'Volume', status: 'fail', detail: `${dir} is not writable`, fix: 'Mount the Fly volume at /data' };
  }
  const { bavail, bsize } = statfsSync(dir);
  const free = bavail * bsize;
  const gb = (free / 1024 ** 3).toFixed(1);
  return free < LOW_SPACE_BYTES
    ? { name: 'Volume', status: 'warn', detail: `${dir}: only ${gb} GB free`, fix: 'Extend it with fly volumes extend' }
    : { name: 'Volume', status: 'ok', detail: `${dir}: ${gb} GB free` };
}

function originCheck(config: Config): Check {
  return config.web.origin
    ? { name: 'Origin', status: 'ok', detail: config.web.origin }
    : {
        name: 'Origin',
        status: 'fail',
        detail: 'not set — passkeys are bound to the address the browser uses',
        fix: 'Set QUAIL_WEB_ORIGIN in fly.toml, or web.origin in config.toml',
      };
}

function passkeysCheck(): Check {
  const count = listPasskeys().length;
  return count > 0
    ? { name: 'Passkeys', status: 'ok', detail: `${count} registered` }
    : {
        name: 'Passkeys',
        status: 'fail',
        detail: 'none registered — nobody can sign in',
        fix: 'Run quail web enroll on the server (fly ssh console) and open the link it prints',
      };
}
