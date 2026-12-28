/**
 * One-line instructions appended to run_command output for setup blockers a small model misreads. Each comes from a
 * real session or a real tool's output: ornith-1.5:9b read npm 11's allowScripts warning, ran the approve command
 * inside node_modules/<pkg>, then tried to install node-gyp globally, which `npm rebuild` never needs (npm bundles
 * it). The table stays short and conservative: a hint that fires on the wrong output costs more than no hint.
 */

import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { parseShellLine } from './shellwords';

/**
 * A package name as npm writes it (`name`, `@scope/name`). It must start with a letter, digit or `@`, so text in
 * the output can't slip an option such as `--force` into a hint.
 */
const PKG = String.raw`(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*`;

/** Package names from npm's `npm warn install-scripts   name@1.2.3 (install: …)` lines. */
function unapprovedScripts(output: string): string[] {
  if (!/install scripts not yet covered by allowScripts/.test(output)) return [];
  const names = [...output.matchAll(new RegExp(String.raw`install-scripts\s+(${PKG})@\S+\s+\(`, 'gi'))].map(
    (m) => m[1],
  );
  return [...new Set(names)];
}

/** The package names in npx's `canceled due to missing packages and no YES option: ["pkg@1.0.0"]`. */
function npxMissing(output: string): string[] {
  const list = output.match(/canceled due to missing packages and no YES option:\s*\[([^\]]*)\]/)?.[1];
  if (!list) return [];
  return [...list.matchAll(new RegExp(`"(${PKG})(?:@[^"]*)?"`, 'gi'))].map((m) => m[1]);
}

/** Homebrew formulas for common tools whose names differ from the command, or are worth naming. */
const BREW_FORMULAS: Record<string, string> = {
  node: 'node',
  npm: 'node',
  npx: 'node',
  python3: 'python',
  pip3: 'python',
  rg: 'ripgrep',
  jq: 'jq',
  sqlite3: 'sqlite',
  cmake: 'cmake',
  'pkg-config': 'pkgconf',
  go: 'go',
};

/**
 * The python3 or pip3 that macOS users have when the bare name is missing. macOS ships no `python` or `pip` command,
 * and models type the short names by habit, so the hint names the one that works.
 */
const SIBLINGS: Record<string, string> = { python: 'python3', pip: 'pip3' };

/** The installed sibling of a missing command, when SIBLINGS names one. */
function siblingOf(program: string): string | undefined {
  return Object.hasOwn(SIBLINGS, program) ? SIBLINGS[program] : undefined;
}

/** Whether a program is on PATH, looked up when called so a test can pass its own `has` instead. */
function onPath(program: string): boolean {
  return (process.env.PATH ?? '').split(delimiter).some((dir) => dir && existsSync(join(dir, program)));
}

/** The program a shell said it couldn't find (`zsh:1: command not found: jq`, `bash: jq: command not found`). */
function missingCommand(output: string): string | undefined {
  return (
    output.match(/command not found: ([\w.+-]+)/)?.[1] ?? output.match(/(?:^|\s)([\w.+-]+): command not found/m)?.[1]
  );
}

/** The install line for a missing tool, or undefined when it isn't one quail knows. */
function installHint(program: string): string | undefined {
  if (program === 'rustc' || program === 'cargo')
    return 'Install Rust with `brew install rustup` and then `rustup-init -y` (ask the user first).';
  const formula = BREW_FORMULAS[program];
  return formula ? `Install it with \`brew install ${formula}\` (ask the user first).` : undefined;
}

/**
 * Ready lines that servers and watchers print once they are up (dev servers, `http.server`, Flask, `tsc --watch`,
 * express). A model that runs one in the foreground waits out the whole timeout and then retries it, so these
 * lines tell quail the command will not exit on its own.
 */
const SERVER_READY: RegExp[] = [
  /listening on\b/i,
  /\blistening at\b/i,
  /\bLocal:\s+https?:\/\//i,
  /\bready in \d/i,
  /running on https?:\/\//i,
  /serving http on/i,
  /server (?:is )?(?:running|started) (?:at|on)/i,
  /watching for file changes/i,
  /\bwaiting for (?:file )?changes/i,
];

/**
 * The hint for a foreground command that is only `cd <dir>`, or undefined for any other command. Each run_command
 * starts in the project folder, so the model's next command would run in the wrong place; the hint shows the
 * model to chain the cd in front of it. Only a lone cd gets it: `cd x && y` already does that, and a cd that
 * is unresolved (`cd $HOME`) could go anywhere. The caller adds the `[hint: …]` wrapper and checks the exit code.
 */
export function cdHint(command: string): string | undefined {
  const { statements } = parseShellLine(command);
  if (statements.length !== 1) return undefined;
  const [{ argv, unresolved }] = statements;
  if (unresolved || argv.length !== 2 || argv[0] !== 'cd') return undefined;
  // Quoted again when needed: argv has the quotes removed, and the hint must be a command line that works.
  const dir = /^[\w./~-]+$/.test(argv[1]) ? argv[1] : `'${argv[1].replace(/'/g, "'\\''")}'`;
  return `each run_command starts in the project folder, so this cd doesn't carry over to the next command. Put it in front: cd ${dir} && <command>.`;
}

/**
 * Whether a command has a statement run in the background with a bare `&` (`sleep 9 & echo hi`, `npm run dev &`).
 * `&&`, `&>`, `>&`, `<&` and `|&` are not background runs. Quotes and escapes are skipped, so `echo '&'` is not one.
 * The parser splits statements on `&` and doesn't keep the separator, so this scans the text itself.
 */
export function hasBackgroundAmpersand(command: string): boolean {
  let quote: '"' | "'" | undefined;
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = undefined;
      else if (c === '\\' && quote === '"') i++;
      continue;
    }
    if (c === '\\') i++;
    else if (c === '"' || c === "'") quote = c;
    else if (c === '&' && isBackgroundAt(command, i)) return true;
  }
  return false;
}

/** Whether the `&` at `i` (outside quotes) is a background operator rather than part of a redirect or `&&`. */
function isBackgroundAt(command: string, i: number): boolean {
  const before = command[i - 1];
  const after = command[i + 1];
  return ![after, before].some((c) => c === '&' || c === '>' || c === '<' || c === '|');
}

/**
 * The hint for a foreground command that timed out while its output shows a server or watcher running, or
 * undefined for any other output. The caller adds the `[hint: …]` wrapper. It only runs after a timeout, so a
 * build that finishes normally never gets it.
 */
export function serverHint(output: string): string | undefined {
  if (!SERVER_READY.some((re) => re.test(output))) return undefined;
  return 'this looks like a server or watcher, which keeps running until stopped. Run it again with background=true, then use the jobs tool to read its output.';
}

/**
 * The hint for a git command that only reads and stopped at something its partial clone (`--filter=blob:none`) lacks, or
 * undefined for any other output. git downloads that when it is asked for and stores it in the project, which is closed
 * to such a command (readingProfile in src/sandbox.ts). With an option before its subcommand git's line no longer counts
 * as one that only reads, so it asks or runs as any other command. Plan mode refuses that one, so there the hint names
 * none. The caller adds the `[hint: …]` wrapper.
 */
export function partialCloneHint(output: string, { planMode }: { planMode: boolean }): string | undefined {
  if (!/^fatal: could not fetch [0-9a-f]{40,64} from promisor remote$/m.test(output)) return undefined;
  const missing = 'this clone was made without all of the older content. git downloads it when it is needed, but';
  if (planMode)
    return `${missing} can't store it in the project in plan mode, whatever the command. Go on without it, and say in your plan what you could not read.`;
  return `${missing} a command that only reads can't store it in the project. Run it as \`git --no-pager <the same subcommand and words>\`: that runs as a command that may write.`;
}

/**
 * The hints for one command's output, each a `[hint: …]` line, in the order of the table. `brew` says whether
 * Homebrew install lines apply (macOS). `has` says whether a program is installed (default: a PATH lookup).
 */
export function setupHints(output: string, o: { brew: boolean; has?: (program: string) => boolean }): string[] {
  const has = o.has ?? onPath;
  const hints: string[] = [];
  const scripts = unapprovedScripts(output);
  if (scripts.length) {
    const pkgs = scripts.join(' ');
    hints.push(
      `Run \`npm install-scripts approve ${pkgs}\` from the project root, then \`npm rebuild ${pkgs}\`. Don't install node-gyp; npm includes it.`,
    );
  }
  const npx = npxMissing(output);
  if (npx.length) hints.push(`Use \`npx --yes ${npx[0]}\` or add it as a dev dependency.`);
  if (/externally-managed-environment/.test(output))
    hints.push(
      'Create a virtualenv in the project: `python3 -m venv .venv && .venv/bin/pip install <package>`, then use .venv/bin/python.',
    );
  const missing = missingCommand(output);
  const sibling = missing && siblingOf(missing);
  if (missing && sibling && has(sibling)) {
    hints.push(`${missing} isn't installed here, but ${sibling} is: use ${sibling}.`);
  } else if (o.brew) {
    const install = missing && installHint(missing);
    if (install) hints.push(install);
  }
  return hints.map((h) => `\n[hint: ${h}]`);
}
