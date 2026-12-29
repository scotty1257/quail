import type { Config } from '../config';
import type { KeeperParts, KeeperState } from '../keeper/types';
import { stopOnSignals } from '../shutdown';
import type { CliArgs } from './args';
import { failWhenPrinted } from './fail';
import { say } from './print';

const WHAT_IT_DOES = [
  "Quail does the assistant's work here, without the Quail app: it looks at what you switched on under [sources] in",
  'config.toml, and does what is due. Press ctrl+c to end it.',
].join(' ');

/**
 * What is said when the keeper comes to a state. The rest of them last a moment, or end the command. A state has more
 * than one cause, so each line has to be true of all of them; an error is in the log, on the line before.
 */
const SAID: Partial<Record<KeeperState, string>> = {
  working: 'It works now.',
  paused:
    "Quail does nothing by itself now: the assistant is paused, or config.toml can't be read. When it is paused, quail assistant resume in another terminal goes on.",
  elsewhere:
    "This quail doesn't do the work yet: the Quail app or quail keep in another terminal does it already, or quail can't tell whether one does. It tries again every 30 seconds.",
};
const SWITCHED_OFF = 'The assistant was switched off, so this ends too.';
const ENDING = 'Ending. What quail has begun is finished first, which can take a minute.';

/** Why `quail keep` can't begin, or undefined when it can. */
function whyNot({ assistant }: Config, { rest }: CliArgs, platform: NodeJS.Platform): string | undefined {
  if (rest.length)
    return `quail keep takes nothing after it. To send that as a message, run quail chat keep ${rest.join(' ')}`;
  if (platform !== 'darwin') return 'quail keep runs on a Mac: the calendar, mail and messages it looks at are there.';
  if (!assistant.on)
    return 'The assistant is off. Turn it on with quail assistant on, or run quail assistant setup first.';
  return undefined;
}

/** `quail keep`: does what the Quail app does by itself in the background, for as long as the terminal is open. */
export async function keepCommand(config: Config, args: CliArgs, platform = process.platform): Promise<void> {
  const refusal = whyNot(config, args, platform);
  if (refusal) return failWhenPrinted(refusal);
  const { macParts, withFeatures } = await import('../keeper/keeper');
  await keepUntilStopped(config, withFeatures(config, macParts()), stopOnSignals);
  // Whatever is still open: a source's connection must not keep the terminal.
  process.exit(0);
}

/** Runs a keeper and says how it goes. Resolves once it has ended: by what `onStop` is given, or with the switch. */
export async function keepUntilStopped(
  config: Config,
  parts: KeeperParts,
  onStop: (stop: () => Promise<void>) => void,
): Promise<void> {
  const [{ createKeeper }, { closeDb }] = await Promise.all([import('../keeper/keeper'), import('../store/db')]);
  let last: KeeperState | undefined;
  let ending: Promise<void> | undefined;
  await new Promise<void>((resolve) => {
    const end = (why: string) => {
      ending ??= Promise.resolve().then(async () => {
        say(why);
        await keeper.stop();
        closeDb();
        resolve();
      });
      return ending;
    };
    const tell = () => {
      if (keeper.state === last) return;
      last = keeper.state;
      if (last === 'off') void end(SWITCHED_OFF);
      const said = SAID[last];
      if (said) say(said);
    };
    const keeper = createKeeper(config, { ...parts, changed: tell });
    onStop(() => end(ENDING));
    say(WHAT_IT_DOES);
    keeper.start();
    // The switch may have been turned since this command read it.
    tell();
  });
}
