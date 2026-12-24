import { parseSlash } from '../../custom/commands';
import { COMMAND_DESCRIPTORS, type CommandDescriptor } from '../commands';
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
import { cmdCompact, cmdDelete, cmdDiff, cmdEdit, cmdRetry, cmdRewind, cmdUndo } from './history';
import type { CommandHandler, CommandHost, ModelChoices } from './host';
import { cmdMockup } from './mockup';
import { cmdConnect, cmdHeavy, cmdModel } from './model';
import { cmdConfig, cmdCopy, cmdExport, cmdMemory, cmdResume, cmdSwitchMode, cmdTodos } from './session';
import { cmdView3d } from './view3d';

export { PAGE_SHORTCUTS } from './general';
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
  '/settings': (c) => c.host.open('settings'),
  '/doctor': cmdDoctor,
  '/view3d': cmdView3d,
  '/mockup': cmdMockup,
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

/**
 * `run` for a command that waits until quail is idle. What it reads before it asks (a search, a model list, the
 * checkpoints) leaves the owner time to send a message, and its answer would then change the conversation under that
 * turn. So it asks nothing while something else runs, drops an answer given meanwhile, and says so.
 */
function whileIdle(run: CommandHandler): CommandHandler {
  return (ctx) => {
    const { host, cmd, arg } = ctx;
    const idle = () => {
      if (!host.busy()) return true;
      const line = `${cmd} ${arg}`.trim();
      host.notice(`Quail started on something else, so ${line} stopped. Type it again once quail is done.`, 'warn');
      return false;
    };
    const asking =
      <P>(ask: (p: P) => Promise<string | undefined>) =>
      async (p: P) => {
        const answer = idle() ? await ask(p) : undefined;
        return answer !== undefined && idle() ? answer : undefined;
      };
    const browse = host.browseModels;
    const browseModels = (choices: ModelChoices) =>
      idle() && browse?.({ ...choices, select: (value) => idle() && choices.select(value) });
    const asks = { pick: asking(host.pick), confirm: asking(host.confirm), ...(browse ? { browseModels } : {}) };
    return run({ ...ctx, host: { ...host, ...asks } });
  };
}

/** The built-in commands in /help order. */
export const BUILTIN_COMMANDS: readonly BuiltinCommand[] = COMMAND_DESCRIPTORS.map((d) => ({
  descriptor: d,
  run: d.waitsForIdle ? whileIdle(handlerFor(d.name)) : handlerFor(d.name),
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
