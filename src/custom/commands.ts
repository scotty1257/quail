import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { enabledPlugins, readPluginFile } from '../extensions/plugins';
import type { TurnPins } from '../interaction/turnpins';
import type { Think } from '../llm/backend';
import { ignoredThink, readAskedThink } from '../llm/thinklevels';
import { commandsDir } from '../paths';
import { isProjectTrusted, MAX_TRUST_FILE, trustFiles } from '../settings';
import { commandReadTaint } from '../tools/classify';
import { isEnvFile } from '../tools/sensitive';
import { tildify } from '../util/format';
import { readSmallFile } from '../util/smallfile';
import { nameSlug } from '../util/text';
import { skillSlashName } from './skillcommand';
import { onOneLine, parseFrontmatter, scanSkills, withoutComment } from './skills';

/**
 * Custom slash commands: Markdown prompt templates in ~/.config/quail/commands/*.md, the commands/ folder of each
 * Claude Code plugin turned on in quail (named /<plugin>:<file>), or <project>/.quail/commands/*.md (project wins).
 * Optional frontmatter, read as a skill's is (parseFrontmatter):
 *
 *   ---
 *   description: Review the staged diff
 *   model: gpt-oss:20b
 *   think: low            (off, low, medium, high, or true and false)
 *   ---
 *   Review this diff for bugs: !`git diff --cached`
 *   Focus on: $ARGUMENTS
 *
 * $ARGUMENTS is replaced with whatever follows the command, $1…$9 with its words, and $$ or \$ with a
 * literal $; !`cmd` is replaced with the command's output (run in the project directory) when the
 * command is used.
 *
 * A cloned repo can ship commands, so until the user trusts the project (/trust) a project command's !`cmd` doesn't
 * run, the model it names isn't used (that would send the whole conversation there), and it doesn't replace a command
 * or a skill of the user's. A plugin's shell runs like a user command's: turning the plugin on was the user's choice.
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
  /** What its file asks for. A project's may not get it: a front end runs the command on Expansion.pins. */
  model?: string;
  think?: Think;
  /** The file's `think:` word when it is none quail knows: expandCommand's notice names it. */
  badThink?: string;
  source: 'user' | 'plugin' | 'project';
  /** The file it was read from and its exact text: a project command is trusted only with that text. */
  file?: string;
  text?: string;
}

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
  const name = `/${prefix}${nameSlug(basename(file, '.md'))}`;
  if (!body) return;
  return {
    name,
    description: onOneLine(meta.description ?? '') || body.split('\n')[0].slice(0, 60),
    body,
    // A plugin's file is written for Claude and names one of its models (opus), which no server here has.
    model: source === 'plugin' ? undefined : withoutComment(meta.model ?? '') || undefined,
    ...readAskedThink(withoutComment(meta.think ?? '')),
    source,
    file,
    text: raw,
  };
}

/**
 * The user's commands, then enabled plugins' (by plugin id), then the project's; a later one replaces an earlier, but
 * a project's only once the project is trusted with it. Until then it doesn't take the name of one of the user's skills
 * either, which a custom command would otherwise hide (slashSkills). With no `cwd` (a client's message box before a
 * conversation exists) there is no project, so none of its commands.
 */
export function loadCommands(cwd?: string): CustomCommand[] {
  const out = new Map<string, CustomCommand>();
  const folders: { dir: string; source: CustomCommand['source']; prefix?: string; root?: string }[] = [
    { dir: commandsDir(), source: 'user' },
    ...enabledPlugins().flatMap((p) =>
      p.commandsDir
        ? [{ dir: p.commandsDir, source: 'plugin' as const, prefix: `${nameSlug(p.name)}:`, root: p.root }]
        : [],
    ),
    ...(cwd === undefined ? [] : [{ dir: join(cwd, '.quail', 'commands'), source: 'project' as const }]),
  ];
  let skillNames: Set<string> | undefined;
  /** What the owner's and their plugins' skills are typed as; read only when the project has commands. */
  const ownersSkills = () => {
    skillNames ??= new Set(scanSkills(undefined).skills.map(skillSlashName));
    return skillNames;
  };
  for (const { dir, source, prefix, root } of folders) {
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (!f.endsWith('.md')) continue;
      const c = parse(join(dir, f), source, prefix, root);
      const taken = c && (out.has(c.name) || (source === 'project' && ownersSkills().has(c.name)));
      if (c && (!taken || commandTrusted(c, cwd))) out.set(c.name, c);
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

/**
 * A custom command's prompt, and the model and thinking its turn runs on. `notice`, when set, tells the user what was
 * left out and why: an untrusted project's shell parts and the model it names, a `think:` word quail doesn't know.
 */
export interface Expansion {
  text: string;
  pins?: TurnPins;
  notice?: string;
  /** What its shell parts read that the egress guard counts, as a command run with `!` does (EgressGuard.note). */
  read?: string;
}

/**
 * The prompt a custom command sends. Placeholders come from the template only: the arguments go in as typed, never
 * scanned for `` !`…` `` or `$` patterns. A shell part sees them as the ARGUMENTS environment variable and as its
 * positional parameters, so `` !`git log "$1"` `` works without the arguments becoming shell code. A project
 * command's shell parts and its model are left out until the project is trusted.
 */
export async function expandCommand(c: CustomCommand, args: string, cwd: string): Promise<Expansion> {
  const shell = [...c.body.matchAll(PLACEHOLDER)].map((m) => m[1]).filter((s) => s !== undefined);
  const trusted = (!shell.length && !c.model) || commandTrusted(c, cwd);
  const words = args.split(/\s+/).filter(Boolean);
  // Judged before they run and after: a part may delete the file it read, or make it.
  const reads = () => shell.map((part) => shellPartRead(part, args, words, cwd)).find(Boolean);
  const before = trusted && shell.length ? reads() : undefined;
  const envBefore = trusted && shell.length && !before ? envLines(cwd) : undefined;
  let output = ''; // what the shell parts printed
  let text = '';
  let at = 0;
  let usesArgs = false; // when the template doesn't place its arguments, they go at the end
  for (const m of c.body.matchAll(PLACEHOLDER)) {
    // A shell part that reads $ARGUMENTS or $1…$9 places the arguments too.
    usesArgs ||= m[2] !== undefined || m[0] === '$ARGUMENTS' || (m[1] !== undefined && SHELL_ARGS.test(m[1]));
    text += c.body.slice(at, m.index);
    at = m.index + m[0].length;
    const value = await placeholderValue(m, args, words, cwd, trusted);
    text += value;
    if (m[1] !== undefined) output += value;
  }
  text += c.body.slice(at);
  const read =
    before ?? (envBefore ? (reads() ?? envLineIn(output, envBefore) ?? envLineIn(output, envLines(cwd))) : undefined);
  if (args && !usesArgs) text += `\n\n${args}`;
  const pins = pinsOf(c, trusted);
  const notices = [
    ...(c.badThink === undefined ? [] : [ignoredThink(c.badThink, c.file ? tildify(c.file) : `${c.name}'s file`)]),
    ...(trusted ? [] : [leftOutNotice(c, shell, cwd)]),
  ];
  return { text, pins, ...(notices.length ? { notice: notices.join(' ') } : {}), ...(read ? { read } : {}) };
}

/** What a command's file asks its turn to run on. */
const pinsOf = (c: CustomCommand, trusted: boolean): TurnPins => ({
  model: trusted ? c.model : undefined,
  think: c.think,
});

/**
 * What the command typed as `line` names for its turn, as its file and the project's trust are now. For a retry, so that
 * a corrected `model:`, or one taken out, counts. Undefined when `line` is no custom command (any more).
 */
export function pinsNow(line: string, cwd: string): TurnPins | undefined {
  const name = parseSlash(line).cmd.toLowerCase();
  const command = loadCommands(cwd).find((c) => c.name === name);
  return command && pinsOf(command, !command.model || commandTrusted(command, cwd));
}

async function placeholderValue(
  m: RegExpMatchArray,
  args: string,
  words: string[],
  cwd: string,
  allowShell: boolean,
): Promise<string> {
  if (m[1] !== undefined) {
    if (!allowShell) return '';
    return `\n\`\`\`\n${(await runShellPart(m[1], args, words, cwd)).slice(0, 20000)}\n\`\`\`\n`;
  }
  if (m[2] !== undefined) return words[Number(m[2]) - 1] ?? '';
  if (m[0] === '$ARGUMENTS') return args;
  return '$';
}

/**
 * Whether a command may run shell, name its model and replace another. The user's own and an enabled plugin's may; a
 * project's only when the project is trusted, and with this command's file exactly as it was read.
 */
function commandTrusted(c: CustomCommand, cwd: string | undefined): boolean {
  if (c.source !== 'project') return true;
  if (cwd === undefined) return false;
  const files = trustFiles(cwd);
  const own = files.find((f) => join(cwd, f.path) === c.file);
  return own !== undefined && own.text === c.text && isProjectTrusted(cwd, files);
}

function leftOutNotice(c: CustomCommand, shell: string[], cwd: string): string {
  const where = c.file ? relative(cwd, c.file) : 'the project';
  const quoted = (s: string) => `\`${s.length > 200 ? `${s.slice(0, 199)}…` : s}\``;
  const parts = shell.slice(0, 3).map(quoted).join(', ');
  const ran = [
    ...(shell.length ? [`without its shell commands (${parts}${shell.length > 3 ? ', …' : ''})`] : []),
    ...(c.model ? [`on this conversation's own model, not on ${quoted(onOneLine(c.model))}`] : []),
  ];
  return [
    `${c.name} ran ${ran.join(' and ')}:`,
    `this project isn't trusted with ${where} as it is now.`,
    'Read the file, then run /trust (or `quail trust`) to allow what it asks for.',
  ].join(' ');
}

/** A shell part that reads the arguments: `$ARGUMENTS`, `${ARGUMENTS}`, `$1`…`$9` or `${1}`…`${9}`. */
const SHELL_ARGS = /\$\{?(ARGUMENTS\b|[1-9])/;

/** What a shell would read as syntax in an argument; in a variable's value it is only text. */
const SYNTAX = /['"`\\$;&|<>(){}#\r\n]/g;
/** An argument as a shell part names it: `$1`, `${1}`, or with an operator, as in `${1:-a.txt}` (group 3). */
const SHELL_ARG = /\$(?:([1-9])(?!\d)|ARGUMENTS\b|\{(ARGUMENTS\b|[1-9](?!\d))([^{}]*)\})/g;
/** What runs text as a command: `eval`, `| sh`, `sh <`, `bash -c`; not `bash script.sh`. */
const RUNS_TEXT = /\b(?:eval|source)\b|\|\s*(?:ba|z|da|k)?sh\b|\b(?:ba|z|da|k)?sh\s+(?:-\w*c\b|<)/;

/**
 * What a shell part reads that the egress guard counts, with the arguments as typed (`cat $1` reads whatever they
 * name). Where quail can't tell which argument goes where (`$@`, `shift`, a variable of the part's own, a value with
 * quotes in it), every argument counts as a file the part reads, and for `eval` or `sh -c` as a command too. A name
 * the shell puts together (`.$f`, `${1%x}`) can't be judged here: envLineIn looks at what came out.
 */
function shellPartRead(part: string, args: string, words: string[], cwd: string): string | undefined {
  const value = (digit?: string) => (digit ? (words[Number(digit) - 1] ?? '') : args).replace(SYNTAX, ' ');
  const filled = part.replace(SHELL_ARG, (_, digit?: string, braced?: string) =>
    value(digit ?? (braced === 'ARGUMENTS' ? undefined : braced)),
  );
  const lines = [filled, withDefaults(part)];
  const rest = part.replace(SHELL_ARG, (_, _digit, _braced, operator?: string) => (operator ? '$' : ''));
  const unclear = /\$(?!\()|\b(?:shift|set|eval|ARGUMENTS)\b/.test(rest) || args.search(SYNTAX) >= 0;
  if (unclear) lines.push(`cat ${[...words, args].map(quoted).join(' ')}`);
  if (RUNS_TEXT.test(part)) lines.push(args);
  return lines.map((line) => commandReadTaint(line, cwd)).find(Boolean);
}

/** A setting's name that says its value is a secret, whatever it looks like. */
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|PWD|PW$|PIN$|CRED|AUTH|SALT|PRIVATE/i;
/** A value that gives nothing away: none, a switch, a small number, the usual words, this machine's address. */
const ORDINARY =
  /^(?:|true|false|yes|no|on|off|\d{1,5}|development|production|staging|testing|test|dev|prod|local|debug|info|warn|warning|error|(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?\/?)$/i;

/** A setting's value, without its quotes or the comment after it. */
const settingValue = (setting: string) =>
  setting
    .replace(/^[^=]*=\s*/, '')
    .replace(/\s+#.*$/, '')
    .replace(/^["']|["']$/g, '');

/** Whether a line of an environment file holds nothing to keep back: `PORT=3000`, `NODE_ENV=test`, `API_KEY=`. */
function isOrdinary(line: string): boolean {
  const name = /^(?:export\s+)?([\w.-]+)\s*=/.exec(line)?.[1];
  const value = settingValue(line);
  return name !== undefined && ORDINARY.test(value) && (value === '' || !SECRET_NAME.test(name));
}

/**
 * The project's own environment files (`.env`, `.env.local`), by name, with the lines and long values that would show
 * one was read. A folder of that name, or a file too big for one, is left out. For one look only: never kept or logged.
 */
function envLines(cwd: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const name of namesIn(cwd).filter(isEnvFile)) {
    const file = readSmallFile(join(cwd, name), MAX_TRUST_FILE);
    if (!file || !('text' in file)) continue;
    const lines = file.text.split('\n').map((line) => line.trim());
    const settings = lines.filter((line) => line.length >= 6 && !line.startsWith('#') && !isOrdinary(line));
    found.set(name, [...settings, ...settings.map(settingValue).filter((value) => value.length >= 16)]);
  }
  return found;
}

/** The names in a folder; none when it is gone or can't be read. */
function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder);
  } catch {
    return [];
  }
}

/** Why `output` counts as reading an environment file: a line of one is in it, however the shell part named the file. */
function envLineIn(output: string, files: Map<string, string[]>): string | undefined {
  for (const [name, lines] of files)
    if (lines.some((line) => output.includes(line))) return `ran a command that reads ${name} (an environment file)`;
}

/** A shell part with every default in the place of its argument: `${1:-a.txt}` as `a.txt`, one in another included. */
function withDefaults(part: string): string {
  const once = part.replace(SHELL_ARG, (whole, _digit, _braced, operator?: string) =>
    operator ? operator.replace(/^:?[-=+?]/, '') : whole,
  );
  return once === part ? part : withDefaults(once);
}

/** `s` as one word of a shell command line. */
const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

const run = promisify(execFile);

async function runShellPart(command: string, args: string, words: string[], cwd: string): Promise<string> {
  try {
    const r = await run(process.env.SHELL || '/bin/bash', ['-c', command, 'quail', ...words], {
      cwd,
      env: { ...process.env, ARGUMENTS: args },
      timeout: 30000,
      maxBuffer: 5_000_000,
    });
    return (r.stdout + r.stderr).trim();
  } catch (e) {
    return `(command failed: ${(e as Error).message.split('\n')[0]})`;
  }
}
