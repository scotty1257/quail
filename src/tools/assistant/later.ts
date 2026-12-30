import { z } from 'zod';
import type { BackgroundHost } from '../../autonomy/background';
import { QUAIL_SAID } from '../../autonomy/label';
import { whenSaid } from '../../autonomy/said';
import type { Match } from '../../keeper/types';
import { mailAccount } from '../../mail/account';
import { parseDraft, parseEffect, parseInbox } from '../../store/assistant';
import { getDb } from '../../store/db';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';
import { slotOf } from './free-time';
import { messageIdOf, NOT_SET_UP } from './mail';
import { NOT_HERE, refused, runnerOf } from './records';

/**
 * Has the run's feature woken again when something comes, or at a time (docs/superpowers/specs/2026-12-27-assistant/
 * 01-core.md, 9.3): a row of `waits`, which the keeper compares with each new inbox row. Code makes what is waited for
 * from a row the call names, never from what a model writes, so a wait can't be made to look for anything else.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MOST_DAYS = 30;
/** How long a wait lasts when the call doesn't say. */
const DAYS: Record<'reply' | 'change', number> = { reply: 3, change: 7 };

export const WATCHED_IN_A_MISSION = 'Quail already watches for their answer.';
export const NOT_YET = "Quail can't do this yet.";

/** A mail quail sent or is to send, for which no answer can come. */
const WONT_GO = new Set(['declined', 'edited', 'stopped', 'expired', 'failed', 'undone']);

const WAIT = `INSERT INTO waits (runner, ref, match, since, until, made, changed)
VALUES (:runner, :ref, :match, :since, :until, :now, :now)`;

type Wanted = { match: Match; what: string } | { problem: string };

/** The thread a mail row answers in, when it is a reply. */
function threadOfMail(args: Record<string, unknown>): string | undefined {
  if (typeof args.thread === 'string' && args.thread.trim()) return args.thread.trim();
  if (typeof args.draft !== 'number') return undefined;
  const thread = parseDraft(getDb().prepare('SELECT * FROM drafts WHERE id = ?').get(args.draft))?.args.thread;
  return typeof thread === 'string' ? thread : undefined;
}

/** An answer to a mail of quail's: one that names it, or anything somebody writes in its thread. */
function answerTo(item: number | undefined, ctx: Pick<ToolContext, 'config'>): Wanted {
  if (item === undefined) return { problem: 'item is required for a reply: the number mail gave the mail.' };
  const own = mailAccount(ctx.config)?.address;
  if (!own) return { problem: NOT_SET_UP };
  const row = getDb().prepare('SELECT * FROM effects WHERE id = ?').get(item);
  if (!row) return { problem: `There is no mail #${item} of quail's.` };
  const effect = parseEffect(row);
  if (!effect) return { problem: `Quail can't read #${item}.` };
  if (!effect.kind.startsWith('mail.send')) return { problem: `#${item} is no mail that goes to somebody.` };
  if (WONT_GO.has(effect.state)) return { problem: `#${item} won't go out, so no answer can come to it.` };
  const thread = threadOfMail(effect.args);
  const match: Match = { is: 'reply', messageIds: [messageIdOf(effect.key, own)], ...(thread && { thread }) };
  return { match, what: `an answer to #${item}` };
}

/** A change to something that came in, such as an event: its next row in the inbox. */
function changeOf(item: number | undefined): Wanted {
  if (item === undefined) return { problem: 'item is required for a change: the number inbox shows before a row.' };
  const found = parseInbox(getDb().prepare('SELECT * FROM inbox WHERE id = ?').get(item));
  if (!found) return { problem: `There is no row #${item} in the inbox that quail can read.` };
  return { match: { is: 'changed', source: found.source, external: found.external }, what: `a change to #${item}` };
}

/** A time written YYYY-MM-DD HH:MM, on this Mac's clock; undefined for one there isn't. */
function timeOf(until: string): number | undefined {
  if (!whenSaid(until)) return undefined;
  const [day, clock = '00:00'] = until.trim().split(/[ T]/);
  const [year, month, date] = day.split('-').map(Number);
  const [hour, minute] = clock.split(':').map(Number);
  return new Date(year, month - 1, date, hour, minute).getTime();
}

type Asked = {
  for: 'reply' | 'change' | 'time' | 'page';
  item?: number;
  until?: string;
  days?: number;
  hours?: number;
};

/** Until when it waits, or why that can't be. */
function untilOf(a: Asked, now: number): number | { problem: string } {
  let until: number | undefined;
  if (a.until?.trim()) {
    until = timeOf(a.until);
    if (until === undefined) return { problem: 'until is a time, written YYYY-MM-DD HH:MM.' };
  } else if (a.hours !== undefined) until = now + a.hours * HOUR;
  else if (a.days !== undefined) until = now + a.days * DAY;
  else if (a.for === 'time') return { problem: 'For a time, give until (YYYY-MM-DD HH:MM) or hours.' };
  else until = now + DAYS[a.for === 'change' ? 'change' : 'reply'] * DAY;
  if (until <= now) return { problem: 'That time has passed.' };
  if (until > now + MOST_DAYS * DAY) return { problem: `Quail waits at most ${MOST_DAYS} days.` };
  return until;
}

function wanted(a: Asked, ctx: ToolContext): Wanted {
  if (a.for === 'reply') return answerTo(a.item, ctx);
  if (a.for === 'change') return changeOf(a.item);
  if (a.for === 'time') return { match: { is: 'time' }, what: 'the time' };
  return { problem: NOT_YET };
}

function wait(a: Asked, ctx: ToolContext, host: BackgroundHost, now: number): ToolResult {
  const { run } = host;
  const runner = runnerOf(run);
  if (!runner) return refused("This run can't wait for anything.", 'not here');
  // A mission watches for answers itself, and keeps what it waits for in its own rows (spec-missions 7.1).
  if (runner === 'missions') return refused(a.for === 'reply' ? WATCHED_IN_A_MISSION : NOT_YET);
  const what = wanted(a, ctx);
  if ('problem' in what) return refused(what.problem);
  const until = untilOf(a, now);
  if (typeof until !== 'number') return refused(until.problem);
  getDb()
    .prepare(WAIT)
    .run({ runner, ref: run.ref, match: JSON.stringify(what.match), since: host.since, until, now });
  const end = whenSaid(slotOf(until));
  const told = a.for === 'time' ? `Quail starts again on ${end}.` : `Quail waits for ${what.what} until ${end}.`;
  return { output: `${told} A new run starts then: this one need not wait.`, summary: 'waits' };
}

export const laterTool = defineTool({
  name: 'later',
  description: [
    'Has quail come back to this later, in a new run.',
    'for=reply: when somebody answers a mail (item: the number mail gave it). for=change: when a row of the inbox changes, such as an event (item: its number).',
    'for=time: at a time (until, YYYY-MM-DD HH:MM, or hours). for=page: when a page changes (url, about, hours).',
    'days: how long to wait for a reply or a change.',
  ].join(' '),
  schema: z.object({
    for: z.enum(['reply', 'change', 'time', 'page']),
    item: z.number().int().optional(),
    until: z.string().optional().describe('YYYY-MM-DD HH:MM'),
    days: z.number().int().min(1).max(MOST_DAYS).optional(),
    url: z.string().optional(),
    about: z.string().optional(),
    hours: z
      .number()
      .int()
      .min(1)
      .max(MOST_DAYS * 24)
      .optional(),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', runRecord: true }),
  brings: () => QUAIL_SAID,
  label: (a) => `${a.for}${a.item === undefined ? '' : ` #${a.item}`}`,
  async run(a, ctx) {
    if (!ctx.background) return NOT_HERE;
    return wait(a, ctx, ctx.background, Date.now());
  },
});
