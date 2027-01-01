import type { Config } from '../../config';
import { surface } from '../../util/surface';
import { within } from '../../util/within';
import { type CommandContext, type CommandHost, refuse } from './host';

/**
 * /tell-me-when: has quail watch the owner's mail for something (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 7). Security-sensitive: a wish can wake them at night, and this is the only file that stores one
 * (test/layering.test.ts). Only a line the owner sent as a command gets here: what a custom command, a skill, an MCP
 * prompt or a model writes becomes a message and is never read as a command. Nothing is kept before the yes, and the
 * yes keeps the very row the box was made from.
 */

const ON_THE_MAC = 'Quail watches your mail on your Mac. Type /tell-me-when there, in the Quail app or the terminal.';
const NOBODY_TO_ASK = 'Type /tell-me-when in the Quail app or in a terminal: quail asks before it keeps anything.';
const ASSISTANT_OFF =
  "Nothing would watch for it: the assistant isn't on. Turn it on with quail assistant setup, then try again.";
const INITIATIVE_OFF =
  'Nothing would watch for it: quail says nothing by itself. Turn on assistant.initiative in /settings, then try again.';
const NO_MAIL =
  'Nothing would watch for it: quail reads no mail. Set up your mail with quail mail setup, turn on sources.mail in /settings, then try again.';
const TOO_MANY = (most: number) =>
  `Quail watches for ${most} things already, which is the most it can. Try again once one of them has come.`;
const MONEY =
  'Nothing was asked: this conversation has your money records in it, so what you type in it stays on this Mac. Type /tell-me-when in a new conversation.';
const STOPPED = 'Stopped, so quail watches for nothing new.';
const TOOK_TOO_LONG = 'The model took too long, so quail watches for nothing new. Try again once it is less busy.';
const NOT_KEPT = 'Quail watches for nothing new.';
const DAY_PASSED = 'Nothing was kept: the day it was to come by has passed. Type it again.';
const KEPT = 'Quail watches for it.';
const PAUSED = 'The assistant is paused, so quail begins once you resume it.';

/** As long as the model may take while a turn runs, when no key stops it: Esc is the turn's. */
const MOST_MS = 90_000;

/** The first is what Enter and Esc take. */
const CHOICES = [
  { label: 'Cancel', value: 'cancel' },
  { label: 'Watch for it', value: 'watch' },
];

/** Why nothing would come of a wish now; undefined when quail would watch for it. */
async function unwatched(config: Config): Promise<string | undefined> {
  const [{ readState }, { openWants }, { MOST_WISHES }] = await Promise.all([
    import('../../autonomy/state'),
    import('../../store/nudges'),
    import('../../initiative/wants'),
  ]);
  const state = readState();
  if (!config.assistant.on || (!state.running && !state.paused)) return ASSISTANT_OFF;
  if (!config.assistant.initiative) return INITIATIVE_OFF;
  if (!config.sources.mail || !config.mail.address.trim()) return NO_MAIL;
  return openWants().length >= MOST_WISHES ? TOO_MANY(MOST_WISHES) : undefined;
}

/** Whether what is typed here may go to the model that reads it: with money records, only to one on this Mac. */
async function mayAsk(host: CommandHost): Promise<boolean> {
  const { config, holdsMoney } = host.session();
  if (!holdsMoney) return true;
  const [{ runsOnThisMac }, { routeModel }] = await Promise.all([import('../../llm/client'), import('../../config')]);
  return runsOnThisMac(config.host, routeModel(config, config.models.assistant || config.models.chat));
}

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

export async function cmdTellMeWhen({ host, arg }: CommandContext): Promise<void> {
  // A server has neither the mail nor a keeper that would watch it.
  if (surface() === 'web') return refuse(host, ON_THE_MAC);
  if (host.tty !== undefined && process.stdin.isTTY !== true) return refuse(host, NOBODY_TO_ASK);
  const { unfit } = await import('../../initiative/wants');
  const { config } = host.session();
  const why = unfit(arg) ?? (await unwatched(config));
  if (why) return refuse(host, why);
  if (!(await mayAsk(host))) return refuse(host, MONEY);
  const answer = await read(host, arg);
  if (!answer) return host.notice(STOPPED);
  if ('problem' in answer) return host.notice(answer.problem, 'warn');
  const { want, lines } = answer;
  if (host.closing?.()) return;
  const said = await host.confirm({ title: 'Watch your mail for this?', body: lines.join('\n'), choices: CHOICES });
  if (said !== 'watch') return host.notice(NOT_KEPT);
  // The box may have stood there for hours.
  const now = Date.now();
  const late = want.missingBy !== undefined && want.missingBy <= now ? DAY_PASSED : await unwatched(config);
  if (late) return host.notice(late, 'warn');
  const { addWant } = await import('../../store/nudges');
  addWant(want, now);
  const { readState } = await import('../../autonomy/state');
  host.notice(readState().paused ? `${KEPT} ${PAUSED}` : KEPT, 'ok');
}
