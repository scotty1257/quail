import { existsSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { enabledPlugins, readPluginFile } from '../extensions/plugins';
import { commandsDir } from '../paths';
import { type SandboxedRun, spawnSandboxed } from '../sandbox';
import { isProjectTrusted, MAX_TRUST_FILE, trustFiles } from '../settings';
import { readSmallFile } from '../util/smallfile';
import { frontmatterFlag, onOneLine, parseFrontmatter, withoutComment } from './skills';

/**
 * Custom slash commands: Markdown prompt templates in ~/.config/quail/commands/*.md, the commands/ folder of each
 * Claude Code plugin turned on in quail (named /<plugin>:<file>), or <project>/.quail/commands/*.md (project wins).
 * Optional frontmatter, read as a skill's is (parseFrontmatter):
 *
 *   ---
 *   description: Review the staged diff
 *   model: gpt-oss:20b
 *   think: true
 *   ---
 *   Review this diff for bugs: !`git diff --cached`
 *   Focus on: $ARGUMENTS
 *
 * $ARGUMENTS is replaced with whatever follows the command, $1…$9 with its words, and $$ or \$ with a
 * literal $; !`cmd` is replaced with the command's output (run in the project directory) when the
 * command is used. A project command's !`cmd` only runs once the user trusts the project (/trust),
 * since a cloned repo can ship one; until then the command runs without it. A plugin command's runs like a user
 * command's: turning the plugin on was the user's choice.
 */
/**
 * A typed slash command split into its name and arguments. Only the one space (or newline) after the name is
 * dropped, so `/rename  two  spaces` and multi-line arguments reach the command as typed; arguments that are
 * nothing but whitespace count as none.
 */
export function parseSlash(line: string): { cmd: string; args: string } {
  const m = /^(\S*)(?:[ \t]|\r?\n)?([\s\S]*)$/.exec(line.trimStart()) ?? ['', '', ''];
  return { cmd: m[1], args: m[2].trim() ? m[2] : '' };
}

export interface CustomCommand {
  name: string;
  description: string;
  body: string;
  model?: string;
  think?: boolean;
  source: 'user' | 'plugin' | 'project';
  /** The file it was read from and its exact text: a project command's shell runs only if that text is trusted. */
  file?: string;
  text?: string;
}

/** A file or plugin name in the characters a command name keeps: lowercase letters, digits, `-` and `_`. */
const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9-_]/g, '-');

/**
 * The command in `file`. For a plugin's, `prefix` (its `<name>:`) goes before the name, past the sanitizer, and
 * `root` is the plugin folder the file must really be in.
 */
function parse(file: string, source: CustomCommand['source'], prefix = '', root?: string): CustomCommand | undefined {
  // Capped like /trust's read: a project can ship a command file that is a symlink to /dev/zero.
  const found = root ? readPluginFile(root, file, MAX_TRUST_FILE) : readSmallFile(file, MAX_TRUST_FILE);
  if (!found || !('text' in found)) return;
  const raw = found.text;
  const { meta, body } = parseFrontmatter(raw);
  const name = `/${prefix}${slug(basename(file, '.md'))}`;
  if (!body) return;
  return {
    name,
    description: onOneLine(meta.description ?? '') || body.split('\n')[0].slice(0, 60),
    body,
    model: withoutComment(meta.model ?? '') || undefined,
    think: frontmatterFlag(meta.think),
    source,
    file,
    text: raw,
  };
}

/**
 * The user's commands, then enabled plugins' (by plugin id), then the project's; a later one replaces an earlier.
 * With no `cwd` (a client's message box before a conversation exists) there is no project, so none of its commands.
 */
export function loadCommands(cwd?: string): CustomCommand[] {
  const out = new Map<string, CustomCommand>();
  const folders: { dir: string; source: CustomCommand['source']; prefix?: string; root?: string }[] = [
    { dir: commandsDir(), source: 'user' },
    ...enabledPlugins().flatMap((p) =>
      p.commandsDir
        ? [{ dir: p.commandsDir, source: 'plugin' as const, prefix: `${slug(p.name)}:`, root: p.root }]
        : [],
    ),
    ...(cwd === undefined ? [] : [{ dir: join(cwd, '.quail', 'commands'), source: 'project' as const }]),
  ];
  for (const { dir, source, prefix, root } of folders) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const c = parse(join(dir, f), source, prefix, root);
      if (c) out.set(c.name, c);
    }
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A command template's placeholders, matched in one left-to-right pass over the template: `` !`cmd` `` (group 1 is
 * the shell command), `$ARGUMENTS`, `$1`…`$9` (group 2 is the digit), and `$$` or `\$` for a literal `$`. A `$`
 * inside a shell part belongs to that shell part.
 */
const PLACEHOLDER = /!`([^`]+)`|\$ARGUMENTS|\$([1-9])|\$\$|\\\$/g;

/** Whether a placeholder puts the typed arguments in: itself, or in a shell part that reads them. */
const placesArguments = (m: RegExpMatchArray): boolean =>
  m[2] !== undefined || m[0] === '$ARGUMENTS' || (m[1] !== undefined && SHELL_ARGS.test(m[1]));

/** Whether a command's template has a place for the words typed after its name. */
export const takesWords = (c: Pick<CustomCommand, 'body'>): boolean =>
  [...c.body.matchAll(PLACEHOLDER)].some(placesArguments);

/**
 * A custom command's prompt. `notice`, when set, tells the user what was left out of it and why (an untrusted
 * project's shell parts).
 */
export interface Expansion {
  text: string;
  notice?: string;
}

/** Whether a command's message takes a moment to write: it has a shell part to run. */
export const hasShellPart = (c: CustomCommand): boolean => [...c.body.matchAll(PLACEHOLDER)].some((m) => m[1]);

/**
 * The prompt a custom command sends. Placeholders come from the template only: the arguments go in as typed, never
 * scanned for `` !`…` `` or `$` patterns. A shell part sees them as the ARGUMENTS environment variable and as its
 * positional parameters, so `` !`git log "$1"` `` works without the arguments becoming shell code. A project
 * command's shell parts are left out until the project is trusted. `signal` ends the shell part that runs.
 */
export async function expandCommand(
  c: CustomCommand,
  args: string,
  cwd: string,
  signal?: AbortSignal,
): Promise<Expansion> {
  const shell = [...c.body.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((s) => s !== undefined);
  // User and enabled plugin commands are the user's own; only a project's waits for /trust.
  const allowShell = !shell.length || c.source !== 'project' || shellTrusted(c, cwd);
  const words = args.split(/\s+/).filter(Boolean);
  let text = '';
  let at = 0;
  for (const m of c.body.matchAll(PLACEHOLDER)) {
    text += c.body.slice(at, m.index);
    at = m.index + m[0].length;
    text += await placeholderValue(m, args, words, cwd, allowShell && !signal?.aborted, signal);
  }
  text += c.body.slice(at);
  // A template with no place for its arguments gets them at its end.
  if (args && !takesWords(c)) text += `\n\n${args}`;
  return allowShell ? { text } : { text, notice: leftOutNotice(c, shell, cwd) };
}

async function placeholderValue(
  m: RegExpMatchArray,
  args: string,
  words: string[],
  cwd: string,
  allowShell: boolean,
  signal?: AbortSignal,
): Promise<string> {
  if (m[1] !== undefined) {
    if (!allowShell) return '';
    return `\n\`\`\`\n${await runShellPart(m[1], args, words, cwd, signal)}\n\`\`\`\n`;
  }
  if (m[2] !== undefined) return words[Number(m[2]) - 1] ?? '';
  if (m[0] === '$ARGUMENTS') return args;
  return '$';
}

/** A project command's shell may run: the project is trusted, and with this command's file exactly as it was read. */
function shellTrusted(c: CustomCommand, cwd: string): boolean {
  const files = trustFiles(cwd);
  const own = files.find((f) => join(cwd, f.path) === c.file);
  return own !== undefined && own.text === c.text && isProjectTrusted(cwd, files);
}

function leftOutNotice(c: CustomCommand, shell: string[], cwd: string): string {
  const where = c.file ? relative(cwd, c.file) : 'the project';
  const shown = shell
    .slice(0, 3)
    .map((s) => `\`${s.length > 200 ? `${s.slice(0, 199)}…` : s}\``)
    .join(', ');
  return [
    `${c.name} ran without its shell commands (${shown}${shell.length > 3 ? ', …' : ''}):`,
    `this project isn't trusted with ${where} as it is now.`,
    'Read the file, then run /trust (or `quail trust`) to let them run.',
  ].join(' ');
}

/** A shell part that reads the arguments: `$ARGUMENTS`, `${ARGUMENTS}`, `$1`…`$9` or `${1}`…`${9}`. */
const SHELL_ARGS = /\$\{?(ARGUMENTS\b|[1-9])/;

/** How long a shell part may run. */
const SHELL_PART_MS = 30_000;
/** How much of what a shell part prints goes in the message, in characters. */
const SHELL_PART_CHARS = 20_000;

const failed = (why: string) => `(command failed: ${why})`;

/**
 * What a shell part prints, or why it failed. It is a process group of its own, so a stop or the time limit ends all
 * it started, also what ignores the signal: ended alone, the shell of `npm test | tail` left the tests running.
 */
async function runShellPart(
  command: string,
  args: string,
  words: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const run = spawnSandboxed(command, {
      cwd,
      args: ['quail', ...words],
      env: { ARGUMENTS: args },
      timeoutMs: SHELL_PART_MS,
      signal,
    });
    return await output(run);
  } catch (e) {
    return failed((e as Error).message);
  }
}

/** What a started shell part prints, once it has ended, or that it took too long. */
function output(run: SandboxedRun): Promise<string> {
  const { child } = run;
  const printed = { stdout: '', stderr: '' };
  for (const name of ['stdout', 'stderr'] as const)
    child[name].on('data', (text: string) => {
      if (printed[name].length < SHELL_PART_CHARS) printed[name] += text;
    });
  return new Promise((resolve, reject) => {
    const tookTooLong = () => resolve(failed(`it took longer than ${SHELL_PART_MS / 1000} seconds`));
    // The limit doesn't wait for the output to close: a daemon that the shell part started outlives the stop and may
    // keep it open.
    const limit = setTimeout(tookTooLong, SHELL_PART_MS);
    child.on('error', (e) => {
      clearTimeout(limit);
      reject(e);
    });
    run.onEnded((code, endedBy) => {
      clearTimeout(limit);
      // What it started in the background is its owner's, and runs on, as with a hook.
      run.group?.leave();
      if (run.timedOut) tookTooLong();
      else if (code !== 0) resolve(failed(endedBy ? `ended by ${endedBy}` : `exit code ${code}`));
      else resolve((printed.stdout + printed.stderr).trim().slice(0, SHELL_PART_CHARS));
    });
  });
}
