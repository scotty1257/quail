import { isMode } from '../config';
import { type CliArgs, UsageError } from './args';
import { commandFor } from './commands';

/**
 * The command line with its whole prompt in `-p`. A prompt typed without quotes reaches quail as one word for `-p`
 * and the rest beside it (`quail code -p fix the bug`): they are joined in the order they were typed, the words
 * before `-p` included. A mode after `-p` could be either, so it is refused. Any other command name there is a word
 * of the prompt, since that command takes no `-p`. `quail today` writes its own prompt, so it refuses words.
 */
export function gatherPrompt(args: CliArgs): CliArgs {
  const { sub, words, values } = args;
  // The first word that isn't a flag's names the command only when nothing of the prompt came before it.
  const command = words[0]?.print ? undefined : sub;
  if (command === 'today' && words.slice(1).some((w) => w.text.trim()))
    throw new UsageError(
      'quail today takes no words: it writes the briefing itself. To ask about your day, run quail chat "…".',
    );
  if (values.print === undefined || command === 'today' || commandFor(command)) return args;
  if (command === undefined && isMode(sub))
    throw new UsageError(
      `After -p, "${sub}" could be the mode or a word of the prompt. For the mode, put it first: quail ${sub} -p "…". For the prompt, put all of it in quotes: quail -p "… ${sub} …".`,
    );
  const mode = isMode(command) ? command : undefined;
  const prompt = words.slice(mode ? 1 : 0).map((w) => w.text);
  return {
    ...args,
    sub: mode,
    positionals: mode ? [mode] : [],
    rest: [],
    values: { ...values, print: prompt.join(' ').trim() },
  };
}
