import { z } from 'zod';
import { QUAIL_SAID, savable, UNLABELLED } from '../../autonomy/label';
import { whenSaid } from '../../autonomy/said';
import { isForgotten } from '../../initiative/forget';
import { MODEL_KINDS } from '../../initiative/kinds';
import { wishesIn } from '../../initiative/pieces';
import { isAskedFor, pressedMails } from '../../initiative/pressed';
import { personOf } from '../../initiative/sender';
import { jobRow, wokeOf } from '../../keeper/earlier';
import type { InboxItem } from '../../keeper/types';
import { mailIn } from '../../mail/data';
import { addNudge, type NewNudge } from '../../store/nudges';
import { holdsUnseen, inOneLine, isBlank } from '../../util/text';
import { defineTool, type ToolResult, traitsFor } from '../registry';
import { NOT_HERE, refused } from './records';

/**
 * What a look into something that happened would tell the owner (docs/superpowers/specs/2026-12-27-assistant/
 * spec-initiative.md, 5.2). It writes one row of `nudges`, keyed by the job's cause alone, so a try that starts again
 * rewrites it, kind and all. Security-sensitive: the model read a stranger's words, so its guesses only count as
 * guesses: code weighs them (weigh.ts) and decides whether and when the owner hears of it. Who it is from, what it is
 * about and whose words are in it are code's, from the job's rows and what the session has read.
 */

const LONGEST_TITLE = 80;
const LONGEST_TEXT = 300;

export const NOTED = 'Noted. Quail decides when to say it.';
export const NOT_WANTED = 'Your owner no longer wants to hear of this. Call finish.';
export const ONLY_A_LOOK = 'Only a look into something that happened can tell the owner. Go on without it.';

const WHEN = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/;

/** The time of "2026-12-28 15:00" on this Mac's clock; undefined for one that can't be read or doesn't exist. */
function timeOf(by: string): number | undefined {
  const m = WHEN.exec(by.trim());
  if (!m || !whenSaid(by.trim())) return undefined;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
}

/**
 * The new mails the run's job is about, oldest first, and of those the owner pressed Draft an answer on also one from
 * before setup or one of their own, which no look is about otherwise. `isAsked`: they pressed for all of it.
 */
function mailsOfJob(job: number | undefined): { mails: InboxItem[]; isAsked: boolean } {
  const row = job === undefined ? undefined : jobRow(job);
  const woke = row ? wokeOf(row) : [];
  const pressed = pressedMails(woke);
  const mails = woke.filter(
    ({ id, source, kind }) =>
      source === 'mail' && (kind === 'mail.new' || (pressed.has(id) && (kind === 'mail.old' || kind === 'mail.sent'))),
  );
  return { mails, isAsked: isAskedFor(woke) };
}

/** Who wrote the newest of them, as far as code can stand behind it (sender.ts). */
function personOfNewest(mails: readonly InboxItem[]): NewNudge['person'] {
  const newest = mails.at(-1);
  const data = newest && mailIn.safeParse(newest.data).data;
  return newest && data ? personOf(newest, data) : undefined;
}

/** A text of the model's on one line, every sign that draws nothing written out. */
const lineOf = (text: string): string => inOneLine(text.trim());

export const tellTool = defineTool({
  name: 'tell',
  description: [
    'Tells your owner what happened. Call it once, at the end. kind: what it is.',
    `title: the thing itself, at most ${LONGEST_TITLE} characters. text: what you found out or prepared, at most ${LONGEST_TEXT}.`,
    'if_missed, welcome and fades: your honest guess. by: YYYY-MM-DD HH:MM, after which it is of no use.',
    'want: the number of a wish in your message that it meets.',
  ].join(' '),
  schema: z.object({
    kind: z.enum(MODEL_KINDS),
    title: z.string(),
    text: z.string(),
    if_missed: z.enum(['nothing', 'small', 'real', 'serious']),
    welcome: z.enum(['unlikely', 'maybe', 'likely', 'sure']),
    fades: z.enum(['minutes', 'hours', 'days']),
    by: z.string().optional(),
    want: z.number().int().optional(),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', runRecord: true }),
  brings: () => QUAIL_SAID,
  label: (a) => a.kind,
  async run(a, ctx): Promise<ToolResult> {
    const host = ctx.background;
    if (!host) return NOT_HERE;
    if (host.run.purpose !== 'initiative') return refused(ONLY_A_LOOK, 'not here');
    if (isForgotten(host.run.job)) return refused(NOT_WANTED);
    const [title, text] = [a.title.trim(), a.text.trim()];
    if (isBlank(title)) return refused('title is required: the thing itself.');
    if (title.length > LONGEST_TITLE) return refused(`title is at most ${LONGEST_TITLE} characters.`);
    if (text.length > LONGEST_TEXT) return refused(`text is at most ${LONGEST_TEXT} characters.`);
    if (holdsUnseen(title) || holdsUnseen(text)) return refused('Write it without characters that nobody can see.');
    const notes: string[] = [];
    const given = a.by === undefined || isBlank(a.by) ? undefined : a.by;
    const by = given === undefined ? undefined : timeOf(given);
    if (given !== undefined && by === undefined) notes.push(`by was left out: "${lineOf(given)}" is no time.`);
    const isPast = by !== undefined && by <= Date.now();
    if (isPast) notes.push('by was left out: that time is past.');
    const want = a.want !== undefined && wishesIn(host.run.pieces).includes(a.want) ? a.want : undefined;
    if (a.want !== undefined && want === undefined)
      notes.push(`want was left out: wish ${a.want} is not in your message.`);
    const { mails, isAsked } = mailsOfJob(host.run.job);
    const newest = mails.at(-1);
    const person = personOfNewest(mails);
    const nudge: NewNudge = {
      ...{ key: host.run.cause, cause: host.run.cause, topic: host.run.ref, kind: a.kind },
      ...(person && { person }),
      ...{ title: lineOf(title), ...(text && { body: lineOf(text) }) },
      // The model wrote it after it read all that its session has: that is whose words can be in it.
      label: savable(ctx.hasRead ?? UNLABELLED),
      woke: mails.map(({ id }) => id),
      ...(want !== undefined && { want }),
      run: host.run.id,
      said: {
        by: 'model',
        welcome: a.welcome,
        loss: a.if_missed,
        fades: a.fades,
        ...(isAsked && { asked: true as const }),
        ...(ctx.model && { model: ctx.model }),
      },
      at: newest?.at ?? Date.now(),
      ...(by !== undefined && !isPast && { by }),
    };
    try {
      addNudge(nudge, Date.now());
    } catch (e) {
      return refused(`Quail could not write it down: ${e instanceof Error ? e.message : String(e)}`, 'not written');
    }
    return { output: [NOTED, ...notes].join(' '), summary: 'noted' };
  },
});
