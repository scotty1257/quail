import type { OwnCommand } from '../engine/protocol/results';
import { descriptorFor } from '../interaction/commands';
import { mcpPromptCommands } from '../mcp';
import { type PromptCommand, promptNeedsWords, promptUsage } from '../mcp/prompts';
import { type CustomCommand, loadCommands, takesWords } from './commands';
import { skillSlashName, slashSkills } from './skillcommand';
import { type Skill, scanSkills } from './skills';

/**
 * The owner's own slash commands: what `/name` runs besides the built-ins. The terminal's /help and completer, a
 * client's /help and command.list's `own` list all read them from here, so every surface offers exactly what typing
 * would run.
 */

/** One own command, with the word /help puts after it: a custom command's `user`, `plugin` or `project`. */
interface OwnEntry {
  name: string;
  description: string;
  source: OwnCommand['source'];
  label: string;
  /** Whether it waits for words after its name (OwnCommand.needsWords). */
  needsWords: boolean;
}

/**
 * Custom commands no built-in takes, then the skills neither a built-in nor a custom command hides, then the MCP
 * prompts (whose `/<server>:<prompt>` names can't clash). A skill runs without a request, so it never needs words.
 */
function ownEntries(custom: CustomCommand[], skills: Skill[], prompts: PromptCommand[]): OwnEntry[] {
  return [
    ...custom
      .filter((c) => !descriptorFor(c.name))
      .map(
        (c): OwnEntry => ({
          name: c.name,
          description: c.description,
          source: 'command',
          label: c.source,
          needsWords: takesWords(c),
        }),
      ),
    ...slashSkills(skills, custom).map(
      (k): OwnEntry => ({
        name: skillSlashName(k),
        description: k.description,
        source: 'skill',
        label: 'skill',
        needsWords: false,
      }),
    ),
    ...prompts.map(
      (p): OwnEntry => ({
        name: p.name,
        description: p.description,
        source: 'mcp',
        label: 'mcp',
        needsWords: promptNeedsWords(p.prompt),
      }),
    ),
  ];
}

/** The own commands as command.list sends them. `help` is the description alone: the client shows the kind. */
export function ownCommandList(custom: CustomCommand[], skills: Skill[], prompts: PromptCommand[]): OwnCommand[] {
  return ownEntries(custom, skills, prompts).map((e) => ({
    name: e.name,
    help: e.description,
    source: e.source,
    needsWords: e.needsWords,
  }));
}

/** What each own command that waits for words is to be given, by its name, for a list that asks before it runs one. */
export function ownWords(custom: CustomCommand[], prompts: PromptCommand[]): Map<string, string> {
  return new Map([
    ...custom.filter(takesWords).map((c): [string, string] => [c.name, `The words to put after ${c.name}`]),
    ...prompts
      .filter((p) => promptNeedsWords(p.prompt))
      .map((p): [string, string] => [p.name, promptUsage(p.prompt, p.name)]),
  ]);
}

/**
 * The own commands as /help rows: each description marked with where it came from, so a project's command, listed
 * before the project is trusted, reads `(project)`.
 */
export function ownHelpRows(custom: CustomCommand[], skills: Skill[], prompts: PromptCommand[]): [string, string][] {
  return ownEntries(custom, skills, prompts).map((e) => [e.name, `${e.description} (${e.label})`]);
}

/**
 * The commands, skills and prompts for a conversation in `cwd`: the project's commands, its skills once it is
 * trusted, and the user's and turned-on plugins' always. With no `cwd` (home, before a conversation) there is no
 * project to read.
 */
function ownSources(cwd: string | undefined): [CustomCommand[], Skill[], PromptCommand[]] {
  return [loadCommands(cwd), scanSkills(cwd).skills, mcpPromptCommands()];
}

/** command.list's `own` list for a conversation in `cwd` (undefined: no conversation). */
export function ownCommands(cwd: string | undefined): OwnCommand[] {
  return ownCommandList(...ownSources(cwd));
}

/** A client's /help rows after the built-ins, for a conversation in `cwd`. */
export function ownHelp(cwd: string | undefined): [string, string][] {
  return ownHelpRows(...ownSources(cwd));
}
