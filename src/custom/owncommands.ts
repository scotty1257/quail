import type { OwnCommand } from '../engine/protocol/results';
import { descriptorFor } from '../interaction/commands';
import { mcpPromptCommands } from '../mcp';
import type { PromptCommand } from '../mcp/prompts';
import { type CustomCommand, loadCommands } from './commands';
import { skillSlashName, slashSkills } from './skillcommand';
import { type Skill, scanSkills } from './skills';

/**
 * The owner's own slash commands as a client's `/` menu lists them (command.list's `own`): what `/name` runs besides
 * the built-ins. The rules are the terminal's helpList's, so the menu offers exactly what typing would run.
 */

/**
 * Custom commands no built-in takes, then the skills neither a built-in nor a custom command hides, then the MCP
 * prompts (whose `/<server>:<prompt>` names can't clash). `help` is the description alone: the client shows the kind.
 */
export function ownCommandList(custom: CustomCommand[], skills: Skill[], prompts: PromptCommand[]): OwnCommand[] {
  return [
    ...custom
      .filter((c) => !descriptorFor(c.name))
      .map((c): OwnCommand => ({ name: c.name, help: c.description, source: 'command' })),
    ...slashSkills(skills, custom).map(
      (k): OwnCommand => ({ name: skillSlashName(k), help: k.description, source: 'skill' }),
    ),
    ...prompts.map((p): OwnCommand => ({ name: p.name, help: p.description, source: 'mcp' })),
  ];
}

/**
 * The own commands for a conversation in `cwd`: the project's once it is trusted (skills) or present (commands), and
 * the user's and turned-on plugins' always. With no `cwd` (home, before a conversation) there is no project to read.
 */
export function ownCommands(cwd: string | undefined): OwnCommand[] {
  return ownCommandList(loadCommands(cwd), scanSkills(cwd).skills, mcpPromptCommands());
}
