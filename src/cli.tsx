import chalk from 'chalk';
import pkg from '../package.json';
import { type CliArgs, parseCliArgs, UsageError } from './cli/args';
import { onClosedPipe } from './cli/closedpipe';
import { commandFor, mistypedCommand } from './cli/commands';
import { fail } from './cli/fail';
import { refuseContradictions, refuseUnreadFlags } from './cli/flags';
import { HELP } from './cli/help';
import { note } from './cli/print';
import { gatherPrompt } from './cli/prompt';
import { FIRE } from './cli/schedule';
import { sessionCommand } from './cli/session';
import { type Config, DEFAULTS, loadConfig } from './config';
import { setLinks } from './links';
import { dropColours } from './nocolor';
import { LockedDatabase } from './store/db';
import { theme } from './style';

/** quail's entry point: parse the arguments once, load the config, then run a subcommand or a session. */
async function main() {
  // A command whose reader has gone (`quail memory export | head -1`) finishes quietly; headless also stops its turn.
  const output = [process.stdout, process.stderr];
  for (const stream of output) onClosedPipe(stream, () => {});
  dropColours(output);
  const argv = process.argv.slice(2);
  const typed = parseCliArgs(argv);
  if (typed.values.version) return console.log(pkg.version);
  if (typed.values.help) return console.log(HELP);
  const meant = mistypedCommand(argv);
  if (meant)
    fail(
      `Unknown command ${chalk.bold(argv[0])}. Did you mean ${chalk.bold(`quail ${meant}`)}? To send it as a chat message, run ${chalk.bold(`quail chat ${argv[0]}`)}`,
    );
  const args = gatherPrompt(typed);
  refuseUnreadFlags(args);
  refuseContradictions(args);
  const config = startupConfig(args);
  return (commandFor(args.sub) ?? sessionCommand)(config, args);
}

/**
 * Load the config and apply its theme and link settings. A config that fails to load stops quail, except for
 * `quail doctor`, which runs on the defaults so it can show what else is wrong. Problems the app would show as
 * notices are printed here when there will be no app; a missing profile stops everything but the commands that
 * fix or inspect it. Neither stops a scheduled run here: nobody reads what it prints, so it says so itself.
 */
function startupConfig({ sub, rest, values }: CliArgs): Config {
  const scheduled = sub === 'schedule' && rest[0] === FIRE;
  let config: Config;
  try {
    config = loadConfig();
  } catch (e) {
    if (sub !== 'doctor' && !scheduled) fail((e as Error).message);
    config = { ...structuredClone(DEFAULTS), configError: (e as Error).message };
  }
  setLinks(config.ui.links);

  const tui =
    (!sub || sub === 'code' || sub === 'chat' || sub === 'work') &&
    values.print === undefined &&
    !!process.stdin.isTTY &&
    !!process.stdout.isTTY;
  if (config.configIssues?.length && !tui && sub !== 'doctor')
    for (const i of config.configIssues) note(chalk.hex(theme.warn)(`quail: config ${i.path} ${i.message}`));
  const inspects = ['profile', 'config', 'help', 'doctor'].includes(sub ?? '');
  if (config.profileError && !inspects && !scheduled) fail(config.profileError);
  return config;
}

// A command line that could not be read, or a locked database, is no crash: its message says what to do, so one sentence
// and exit 1 (exit 2 means an approval was skipped, in headless). A real crash keeps its stack.
main().catch((e) => {
  const expected = e instanceof UsageError || e instanceof LockedDatabase;
  fail(expected ? e.message : ((e as Error)?.stack ?? String(e)));
});
