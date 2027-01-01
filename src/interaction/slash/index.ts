import { parseSlash } from '../../custom/commands';
import { COMMAND_DESCRIPTORS, type CommandDescriptor } from '../commands';
import { cmdAssistant } from './assistant';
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
} from './general';
import { cmdCompact, cmdDelete, cmdDiff, cmdEdit, cmdFork, cmdRetry, cmdRewind, cmdUndo } from './history';
import type { CommandHandler, CommandHost } from './host';
import { cmdImage } from './image';
import { cmdMockup } from './mockup';
import { cmdConnect, cmdHeavy, cmdModel } from './model';
import { cmdSchedule } from './schedule';
import { cmdConfig, cmdCopy, cmdExport, cmdMemory, cmdResume, cmdSwitchMode, cmdTodos } from './session';
import { cmdTellMeWhen } from './tellmewhen';
import { cmdTune } from './tune';
import { cmdUnload } from './unload';
import { cmdView3d } from './view3d';

export type { CommandContext, CommandHandler, CommandHost, ModelChoices, PickItem, Tone, ViewerShown } from './host';
export { onOff, wantedOn } from './host';

/** The handler for each built-in command, by name. The metadata (names, help, aliases) lives in ../commands.ts. */
const HANDLERS: Record<string, CommandHandler> = {
  '/help': cmdHelp,
  '/code': cmdSwitchMode,
  '/work': cmdSwitchMode,
  '/chat': cmdSwitchMode,
  '/model': cmdModel,
  '/connect': cmdConnect,
  '/heavy': cmdHeavy,
  '/think': cmdThink,
  '/tune': cmdTune,
  '/unload': cmdUnload,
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
  '/edit': cmdEdit,
  '/delete': cmdDelete,
  '/fork': cmdFork,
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
  '/schedule': cmdSchedule,
  '/assistant': cmdAssistant,
  '/tell-me-when': cmdTellMeWhen,
  '/config': cmdConfig,
  '/settings': (c) => c.host.open('settings'),
  '/doctor': cmdDoctor,
  '/view3d': cmdView3d,
  '/mockup': cmdMockup,
  '/image': cmdImage,
  '/exit': cmdExit,
};

/** The handler for a catalogue command. Every catalogue entry needs one, so a gap fails at load, not when typed. */
function handlerFor(name: string): CommandHandler {
  const run = HANDLERS[name];
  if (!run) throw new Error(`no handler for ${name}`);
  return run;
}

/** A built-in command: its catalogue entry and its handler. */
export interface BuiltinCommand {
  descriptor: CommandDescriptor;
  run: CommandHandler;
}

/** The built-in commands in /help order. */
export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = COMMAND_DESCRIPTORS.map((d) => ({
  descriptor: d,
  run: handlerFor(d.name),
}));

/** The built-in a typed word names (by name or alias, case as typed), if any. */
export function findBuiltin(cmd: string): BuiltinCommand | undefined {
  return BUILTIN_COMMANDS.find((c) => c.descriptor.name === cmd || c.descriptor.aliases.includes(cmd));
}

/**
 * Run a typed built-in command against a front end. 'unknown' when the word names no built-in (custom commands and
 * skills are the caller's: they become turns); 'busy' when the command would change things under a running turn,
 * which the caller reports. Neither says anything itself, so each front end words it.
 */
export async function runCommand(host: CommandHost, line: string): Promise<'ran' | 'unknown' | 'busy'> {
  const { cmd, args } = parseSlash(line);
  const command = findBuiltin(cmd);
  if (!command) return 'unknown';
  if (host.busy() && command.descriptor.waitsForIdle) return 'busy';
  // Keyword commands compare a trimmed word; free text (/rename) gets `args` as typed.
  const arg = args.trim();
  await command.run({ host, cmd, args, arg, rest: arg ? arg.split(/\s+/) : [] });
  return 'ran';
}
