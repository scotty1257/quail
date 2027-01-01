import { surface } from '../../util/surface';
import { within } from '../../util/within';
import { type CommandContext, type CommandHost, refuse } from './host';

/**
 * /tell-me-when: has quail watch the owner's mail for something (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 7). Security-sensitive: a wish can wake them at night, and only the few files that ask the owner
 * first may have one kept (src/initiative/watch.ts, test/layering.test.ts). Only a line the owner sent as a command gets
 * here: what a custom command, a skill, an MCP prompt or a model writes becomes a message and is never read as a
 * command. Nothing is kept before the yes, and the yes keeps the very row the box was made from.
 */

const ON_THE_MAC = 'Quail watches your mail on your Mac. Type /tell-me-when there, in the Quail app or the terminal.';
const NOBODY_TO_ASK = 'Type /tell-me-when in the Quail app or in a terminal: quail asks before it keeps anything.';
const MONEY =
  'Nothing was asked: this conversation has your money records in it, and quail keeps the words of a wish and shows them to the models that sort your mail. Type /tell-me-when in a new chat.';
const STOPPED = 'Stopped, so quail watches for nothing new.';
const TOOK_TOO_LONG = 'The model took too long, so quail watches for nothing new. Try again once it is less busy.';
const NOT_KEPT = 'Quail watches for nothing new.';

/** As long as the model may take while a turn runs, when no key stops it: Esc is the turn's. */
const MOST_MS = 90_000;

/** The first is what Enter and Esc take. */
const CHOICES = [
  { label: 'Cancel', value: 'cancel' },
  { label: 'Watch for it', value: 'watch' },
];

/**
 * What the words ask for. With nothing running, the front end shows that quail works, and Esc or Stop ends it. While a
 * turn runs those are the turn's, so there is a limit instead. Undefined when it was stopped.
 */
async function read(host: CommandHost, words: string) {
  const { readWish } = await import('../../initiative/wants');
  const ask = (signal: AbortSignal) => readWish(host.session().config, words, { now: Date.now, signal });
  if (host.busy()) {
    const limit = new AbortController();
    const answer = await within(MOST_MS, ask(limit.signal));
    limit.abort();
    return answer ?? { problem: TOOK_TOO_LONG };
  }
  return host.working('asking', async (signal) => {
    try {
      return await ask(signal);
    } catch (e) {
      if (signal.aborted) return undefined;
      throw e;
    }
  });
}

export async function cmdTellMeWhen({ host, arg }: Pick<CommandContext, 'host' | 'arg'>): Promise<void> {
  // A server has neither the mail nor a keeper that would watch it.
  if (surface() === 'web') return refuse(host, ON_THE_MAC);
  if (host.tty !== undefined && process.stdin.isTTY !== true) return refuse(host, NOBODY_TO_ASK);
  const { unfit } = await import('../../initiative/wants');
  const { keepWish, unwatched } = await import('../../initiative/watch');
  const { config, holdsMoney } = host.session();
  const why = unfit(arg) ?? unwatched(config);
  if (why) return refuse(host, why);
  // Whatever the model is here: the words are kept, and go to the one that sorts mail later.
  if (holdsMoney) return refuse(host, MONEY);
  const answer = await read(host, arg);
  if (!answer) return host.notice(STOPPED);
  if ('problem' in answer) return host.notice(answer.problem, 'warn');
  const { want, lines } = answer;
  if (host.closing?.()) return;
  const said = await host.confirm({ title: 'Watch your mail for this?', body: lines.join('\n'), choices: CHOICES });
  if (said !== 'watch') return host.notice(NOT_KEPT);
  const kept = keepWish(want, config, Date.now());
  host.notice(kept.text, kept.ok ? 'ok' : 'warn');
}
