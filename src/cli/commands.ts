import type { Config } from '../config';
import type { CliArgs } from './args';
import { benchCommand } from './bench';
import { cmdCommand } from './cmd';
import { configCommand } from './config';
import { doctorCommand } from './doctor';
import { evalCommand } from './eval';
import { HELP } from './help';
import { memoryCommand } from './memory';
import { modelsCommand } from './models';
import { profileCommand } from './profile';
import { serveCommand } from './serve';
import { sessionsCommand } from './sessions';
import { setupCommand } from './setup';
import { shellInitCommand } from './shell-init';
import { statsCommand } from './stats';
import { trustCommand } from './trust';

/** A subcommand that runs and returns, without a session: it gets the loaded config and the parsed arguments. */
export type Command = (config: Config, args: CliArgs) => unknown;

/** The subcommands that don't start a session, by the name typed after `quail`. */
export const COMMANDS: Readonly<Record<string, Command>> = {
  models: modelsCommand,
  memory: memoryCommand,
  memories: memoryCommand,
  config: configCommand,
  help: () => console.log(HELP),
  cmd: cmdCommand,
  'shell-init': shellInitCommand,
  eval: evalCommand,
  setup: setupCommand,
  bench: benchCommand,
  stats: statsCommand,
  profile: profileCommand,
  serve: serveCommand,
  sessions: sessionsCommand,
  doctor: doctorCommand,
  trust: trustCommand,
};

/** The subcommands that start a session; any other first word is the start of a chat prompt. */
export const SESSION_COMMANDS = ['chat', 'code', 'ask', 'today'] as const;

/** The command run for `quail <sub>`, or undefined when `sub` starts a session or a prompt. */
export function commandFor(sub: string | undefined): Command | undefined {
  return sub !== undefined && Object.hasOwn(COMMANDS, sub) ? COMMANDS[sub] : undefined;
}
