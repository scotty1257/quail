import { aboutLine } from './about';
import type { McpClient, McpPrompt } from './client';
import { resourceReadTaint } from './resources';
import { readsFiles } from './tools';

/**
 * MCP prompts as slash commands: each running server's prompts become /<server>:<prompt>, and typing one fetches the
 * prompt (prompts/get) and sends its text as a turn, as a custom command does. Pure apart from that fetch, so the
 * terminal (src/ui/slash.ts) and the app host (src/engine/host.ts) share it. ':' appears in no built-in, custom
 * command or skill name, so these never shadow one.
 */

/** A server as the prompt commands need it. */
type PromptServer = Pick<McpClient, 'name' | 'prompts' | 'getPrompt'>;

/** One /<server>:<prompt> command. */
export interface PromptCommand {
  /** As typed and listed: `/<server>:<prompt>`; matched without regard to case. */
  name: string;
  description: string;
  prompt: McpPrompt;
  server: PromptServer;
}

/**
 * What a typed prompt command turned into: the turn's text, or why there is no turn. `read`: what the server read for
 * it that the egress guard counts, as for a custom command (Expansion.read).
 */
export type PromptExpansion = { text: string; read?: string } | { error: string };

/**
 * The commands for these servers' prompts, in server order. A name that can't be typed (it holds whitespace) is left
 * out, and of two that differ only in case the first is kept.
 */
export function promptCommands(servers: PromptServer[]): PromptCommand[] {
  const seen = new Set<string>();
  const out: PromptCommand[] = [];
  for (const server of servers)
    for (const prompt of server.prompts) {
      const name = `/${server.name}:${prompt.name}`;
      if (/\s/.test(name) || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const about = aboutLine(prompt.description, prompt.title) || `MCP prompt ${prompt.name} from ${server.name}`;
      out.push({ name, description: about, prompt, server });
    }
  return out;
}

/** Whether a prompt can't be fetched without words after its name: one of its arguments is required. */
export const promptNeedsWords = (prompt: McpPrompt): boolean => (prompt.arguments ?? []).some((a) => a.required);

/** `Usage: /github:foo <owner> <repo> [state]`: required arguments in <>, optional ones in []. */
export function promptUsage(prompt: McpPrompt, command: string): string {
  const args = (prompt.arguments ?? []).map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`));
  return `Usage: ${[command, ...args].join(' ')}`;
}

/** A word of the typed arguments and where it sits in the text. Double quotes group words and are dropped. */
interface Token {
  raw: string;
  start: number;
  end: number;
}

const TOKEN = /(?:[^\s"]+|"[^"]*"?)+/g;
const KEY_VALUE = /^([A-Za-z_][\w.-]*)=([\s\S]*)$/;

const unquote = (s: string) => s.replace(/"([^"]*)"?/g, '$1');

/**
 * The prompt's arguments from what was typed after the command. `key=value` sets a named argument (the value may be
 * "double quoted"); the other words fill the arguments still unset, in their declared order, and the last of those
 * takes all the remaining text as typed. A missing required argument, an unknown key, or words left over for a
 * prompt with nothing left to fill is an error that says what to type. `command` is the name the usage line shows.
 */
export function parsePromptArgs(
  prompt: McpPrompt,
  argsText: string,
  command = `/${prompt.name}`,
): { args: Record<string, string> } | { error: string } {
  const declared = prompt.arguments ?? [];
  const usage = promptUsage(prompt, command);
  const args: Record<string, string> = {};
  const words: Token[] = [];
  const named: Token[] = [];
  for (const m of argsText.matchAll(TOKEN)) {
    const token = { raw: m[0], start: m.index, end: m.index + m[0].length };
    const kv = KEY_VALUE.exec(token.raw);
    if (!kv) {
      words.push(token);
      continue;
    }
    named.push(token);
    const arg = declared.find((a) => a.name.toLowerCase() === kv[1].toLowerCase());
    if (!arg) {
      const valid = declared.map((a) => a.name).join(', ');
      return {
        error: valid
          ? `${command} has no argument ${kv[1]}; it takes ${valid}. Quote a word with = in it to pass it as text. ${usage}`
          : `${command} takes no arguments.`,
      };
    }
    args[arg.name] = unquote(kv[2]);
  }
  const unset = declared.filter((a) => args[a.name] === undefined);
  for (const [i, arg] of unset.entries()) {
    if (!words.length) break;
    if (i < unset.length - 1) {
      args[arg.name] = unquote((words.shift() as Token).raw);
      continue;
    }
    args[arg.name] = restOf(argsText, words, named);
    words.length = 0;
  }
  if (words.length) return { error: declared.length ? `Too many words. ${usage}` : `${command} takes no arguments.` };
  const missing = declared.find((a) => a.required && !args[a.name]);
  if (missing) return { error: `${command} needs ${missing.name}. ${usage}` };
  return { args };
}

/**
 * The text of the remaining words for the last argument: as typed (spacing and new lines kept) when no key=value sits
 * among them, else the words joined by spaces. A single quoted word loses its quotes.
 */
function restOf(text: string, words: Token[], named: Token[]): string {
  if (words.length === 1) return unquote(words[0].raw);
  const start = words[0].start;
  const end = (words.at(-1) as Token).end;
  if (named.some((n) => n.start > start && n.start < end)) return words.map((w) => unquote(w.raw)).join(' ');
  return text.slice(start, end);
}

/** The prompt command a typed `/<server>:<prompt>` word names, if any. */
export const promptCommandNamed = (cmd: string, commands: PromptCommand[]): PromptCommand | undefined =>
  commands.find((c) => c.name.toLowerCase() === cmd.toLowerCase());

/** The address of each resource in a prompt's text, as McpClient.getPrompt writes it. */
const RESOURCE = /<resource uri="([\s\S]*?)">\n/g;

/**
 * What a prompt's text holds that must not leave the machine, by the rule for a resource the model reads
 * (resourceReadTaint). A resource without an address counts, and so does any text of a server that looks like a file
 * server: quail can't see which files it read.
 */
function promptReadTaint(server: string, text: string): string | undefined {
  for (const [, uri] of text.matchAll(RESOURCE)) {
    const read = uri ? resourceReadTaint({ uri, server }) : `read an unnamed resource through MCP server ${server}`;
    if (read) return read;
  }
  if (readsFiles(server, '')) return `used a prompt of MCP server ${server}, which reads files quail can't check`;
}

/**
 * What a prompt command sends for the arguments typed after it: the prompt's text for the turn, or an error to show
 * instead (a usage line, or the server's own error when prompts/get failed). `signal` stops waiting for the server.
 */
export async function expandPromptCommand(
  command: PromptCommand,
  args: string,
  signal?: AbortSignal,
): Promise<PromptExpansion> {
  const parsed = parsePromptArgs(command.prompt, args, command.name);
  if ('error' in parsed) return parsed;
  try {
    const text = await command.server.getPrompt(command.prompt.name, parsed.args, signal);
    // An empty turn would send the model nothing to answer.
    if (!text.trim())
      return { error: `MCP server "${command.server.name}" returned an empty prompt for ${command.prompt.name}.` };
    const read = promptReadTaint(command.server.name, text);
    return { text, ...(read && { read }) };
  } catch (e) {
    return {
      error: `MCP server "${command.server.name}" couldn't give the prompt ${command.prompt.name}: ${(e as Error).message}`,
    };
  }
}
