import { type CustomCommand, expandCommand, loadCommands, parseSlash } from '../commands';
import { COMMAND_DESCRIPTORS } from '../interaction/commands';
import { skillMessage, skillSlashName, slashSkills, waitingSkillNotice } from '../skillcommand';
import { loadSkills, type Skill, scanSkills } from '../skills';

import type { SlashCommand, SlashHost } from './slash/context';
import {
  cmdAgents,
  cmdAuto,
  cmdClear,
  cmdContext,
  cmdDoctor,
  cmdExit,
  cmdHelp,
  cmdJobs,
  cmdMcp,
  cmdOutput,
  cmdPerf,
  cmdPermissions,
  cmdPlan,
  cmdRename,
  cmdSay,
  cmdThink,
  cmdTrust,
  cmdWeb,
} from './slash/general';
import { cmdCompact, cmdDiff, cmdRetry, cmdRewind, cmdUndo } from './slash/history';
import { cmdConnect, cmdHeavy, cmdModel } from './slash/model';
import { cmdConfig, cmdCopy, cmdExport, cmdMemory, cmdResume, cmdSwitchMode, cmdTodos } from './slash/session';

export { onOff, type Picker, type SlashCommand, type SlashContext, type SlashHost } from './slash/context';

/** The handler for each built-in command, by name. The metadata (names, help, aliases) lives in src/interaction. */
const HANDLERS: Record<string, SlashCommand['run']> = {
  '/help': cmdHelp,
  '/code': cmdSwitchMode,
  '/chat': cmdSwitchMode,
  '/model': cmdModel,
  '/connect': cmdConnect,
  '/heavy': cmdHeavy,
  '/think': cmdThink,
  '/output': cmdOutput,
  '/auto': cmdAuto,
  '/plan': cmdPlan,
  '/agents': cmdAgents,
  '/mcp': cmdMcp,
  '/jobs': cmdJobs,
  '/permissions': cmdPermissions,
  '/trust': cmdTrust,
  '/web': cmdWeb,
  '/say': cmdSay,
  '/retry': cmdRetry,
  '/rewind': cmdRewind,
  '/undo': cmdUndo,
  '/diff': cmdDiff,
  '/clear': cmdClear,
  '/compact': cmdCompact,
  '/perf': cmdPerf,
  '/context': cmdContext,
  '/resume': cmdResume,
  '/sessions': cmdResume,
  '/rename': cmdRename,
  '/copy': cmdCopy,
  '/export': cmdExport,
  '/memory': cmdMemory,
  '/todos': cmdTodos,
  '/config': cmdConfig,
  '/settings': (c) => c.openSettings(),
  '/doctor': cmdDoctor,
  '/exit': cmdExit,
};

/** The handler for a catalogue command. Every catalogue entry needs one, so a gap fails at load, not when typed. */
function handlerFor(name: string): SlashCommand['run'] {
  const run = HANDLERS[name];
  if (!run) throw new Error(`no handler for ${name}`);
  return run;
}

/** The built-in commands, in the order /help lists them: the catalogue's metadata paired with each handler. */
export const SLASH_COMMANDS: SlashCommand[] = COMMAND_DESCRIPTORS.map((d) => ({
  name: d.name,
  help: d.help,
  ...(d.aliases.length ? { aliases: [...d.aliases] } : {}),
  ...(d.waitsForIdle ? { waitsForIdle: true } : {}),
  run: handlerFor(d.name),
}));

/** The built-in commands' names and help lines, in /help order. */
export const BUILTIN: [string, string][] = SLASH_COMMANDS.map((c) => [c.name, c.help]);

/** The built-in command a typed word runs (by its name or an alias, case as typed), if any. */
export function findCommand(cmd: string): SlashCommand | undefined {
  return SLASH_COMMANDS.find((c) => c.name === cmd || c.aliases?.includes(cmd));
}

/**
 * Every command /help and the completer list: the built-ins, then each custom command that doesn't shadow one, then
 * each skill that neither a built-in nor a custom command hides, marked `(skill)`.
 */
export function helpList(custom: CustomCommand[], skills: Skill[] = []): [string, string][] {
  return [
    ...BUILTIN,
    ...custom
      .filter((c) => !findCommand(c.name))
      .map((c) => [c.name, `${c.description} (${c.source})`] as [string, string]),
    ...slashSkills(skills, custom).map((k) => [skillSlashName(k), `${k.description} (skill)`] as [string, string]),
  ];
}

/**
 * Run a typed slash command. A custom command (a Markdown prompt) is read again from disk so it runs as it is now,
 * since its trust is checked against that text, and becomes a turn (queued while busy). A skill no built-in or custom
 * command hides does the same: its SKILL.md is read again and sent with the arguments. A built-in that would change
 * things under a running turn waits; an unknown word says so.
 */
export async function runSlash(line: string, host: SlashHost): Promise<void> {
  const { cmd, args } = parseSlash(line);
  // Keyword commands compare a trimmed word; free text (custom commands, /rename) gets `args` as typed.
  const arg = args.trim();
  const rest = arg ? arg.split(/\s+/) : [];
  const { s, busy, notice } = host;

  const customCmd = loadCommands(s.cwd).find((c) => c.name === cmd.toLowerCase());
  // A built-in name or alias wins over a custom command file of the same name (quit.md can't replace /quit).
  if (customCmd && !findCommand(cmd)) {
    const expanded = await expandCommand(customCmd, args, s.cwd);
    if (expanded.notice) notice(expanded.notice, 'warn');
    const run = { text: expanded.text, display: line, typed: line, model: customCmd.model, think: customCmd.think };
    if (busy) host.enqueue(run);
    else void host.runTurn(run.text, run);
    return;
  }
  const skill = slashSkill(cmd, s.cwd);
  if (skill) {
    const run = { text: skillMessage(skill, args), display: line, typed: line };
    if (busy) host.enqueue(run);
    else void host.runTurn(run.text, run);
    return;
  }

  const command = findCommand(cmd);
  if (busy && command?.waitsForIdle) {
    notice(`${cmd} has to wait until quail is done — press esc to interrupt first`, 'warn');
    return;
  }
  if (!command) {
    notice(waitingSkillNotice(cmd, scanSkills(s.cwd).waiting, s.cwd) ?? `Unknown command ${cmd} — try /help`, 'warn');
    return;
  }
  await command.run({ ...host, cmd, args, arg, rest });
}

/** The skill a typed word runs, unless a built-in or custom command takes its name. */
function slashSkill(cmd: string, cwd: string): Skill | undefined {
  const word = cmd.toLowerCase();
  return slashSkills(loadSkills(cwd), loadCommands(cwd)).find((k) => skillSlashName(k) === word);
}
