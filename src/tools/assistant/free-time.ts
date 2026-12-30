import { z } from 'zod';
import { QUAIL_SAID } from '../../autonomy/label';
import { whenSaid } from '../../autonomy/said';
import { agendaNow, type Meeting } from '../../keeper/agenda';
import { leftOutFor } from '../../llm/share';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';
import { refused } from './records';

/**
 * When the owner is free, worked out by code from the calendar as the keeper last saw it (docs/superpowers/specs/
 * 2026-12-27-assistant/01-core.md, 9.3, and agendaNow() of spec-initiative). Its answer is quail's own words, so it can
 * go into a reply that a standing yes lets out; what is in the calendar never does.
 */

/** The hours a free time is looked for in, on this Mac's clock. */
export const DAY_STARTS = 9;
export const DAY_ENDS = 18;
/** Times start on the quarter hour, as people offer them. */
const STEP_MS = 15 * 60_000;
const MOST_DAYS = 14;
const MOST_TIMES = 12;
const AT_MOST_A_DAY = 3;

export const NO_CALENDAR = "Quail doesn't look at your calendar.";

const two = (n: number) => String(n).padStart(2, '0');

/** "2026-12-31 09:00", as draft_reply's `when` takes a time back, on this Mac's clock. */
export function slotOf(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** Midnight at the start of a day written YYYY-MM-DD, on this Mac's clock; undefined for a day there isn't. */
function dayOf(from: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(from.trim());
  if (!m) return undefined;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d.getTime() : undefined;
}

/** What takes the owner's time: not what they said no to, nor what the calendar shows as free. */
const isBusy = (m: Meeting): boolean => !m.free && m.accepted !== false;

/** A day's hours, less what is in them. Each span is [start, end). */
function freeIn(day: number, busy: readonly Meeting[]): [number, number][] {
  const date = new Date(day);
  const open = new Date(date.getFullYear(), date.getMonth(), date.getDate(), DAY_STARTS).getTime();
  const close = new Date(date.getFullYear(), date.getMonth(), date.getDate(), DAY_ENDS).getTime();
  let spans: [number, number][] = [[open, close]];
  for (const m of busy) {
    if (m.allDay && m.start < close && m.end > open) return [];
    spans = spans.flatMap(([from, to]): [number, number][] => {
      if (m.end <= from || m.start >= to) return [[from, to]];
      return [
        ...(m.start > from ? [[from, m.start] as [number, number]] : []),
        ...(m.end < to ? [[m.end, to] as [number, number]] : []),
      ];
    });
  }
  return spans;
}

/** The next quarter hour at or after `at`, on this Mac's clock. */
function onTheQuarter(at: number): number {
  const d = new Date(at);
  const past = (d.getMinutes() % 15) * 60_000 + d.getSeconds() * 1000 + d.getMilliseconds();
  return past ? at - past + STEP_MS : at;
}

/** The free times of at least `minutes`, from `from` for `days` days and not before `now`: when each starts, and ends. */
export function freeTimes(
  meetings: readonly Meeting[],
  o: { from: number; days: number; minutes: number; now: number },
): { start: number; end: number }[] {
  const busy = meetings.filter(isBusy);
  const times: { start: number; end: number }[] = [];
  for (let n = 0; n < o.days; n++) {
    const base = new Date(o.from);
    const day = new Date(base.getFullYear(), base.getMonth(), base.getDate() + n).getTime();
    const found = freeIn(day, busy)
      .map(([start, end]) => ({ start: onTheQuarter(Math.max(start, o.now)), end }))
      .filter(({ start, end }) => end - start >= o.minutes * 60_000);
    times.push(...found.slice(0, AT_MOST_A_DAY));
  }
  return times.slice(0, MOST_TIMES);
}

const hourOf = (at: number) => {
  const d = new Date(at);
  return `${two(d.getHours())}:${two(d.getMinutes())}`;
};

function answer(times: readonly { start: number; end: number }[], minutes: number, looked: number): ToolResult {
  const seen = `as quail saw your calendar on ${slotOf(looked)}`;
  if (!times.length)
    return { output: `No free time of ${minutes} minutes then, ${seen}.`, summary: 'none', brings: QUAIL_SAID };
  return {
    output: [
      `Free for ${minutes} minutes or more, between ${two(DAY_STARTS)}:00 and ${DAY_ENDS}:00, ${seen}:`,
      ...times.map(({ start, end }) => `- ${slotOf(start)} (${whenSaid(slotOf(start))}), free until ${hourOf(end)}`),
      'To offer some of them, give draft_reply those you pick in when, written as here: 2026-12-31 09:00.',
    ].join('\n'),
    summary: `${times.length} free`,
    brings: QUAIL_SAID,
  };
}

function lookUp(a: { from: string; days: number; minutes: number }, ctx: ToolContext, now: number): ToolResult {
  const from = dayOf(a.from);
  if (from === undefined) return refused('from is a day, written YYYY-MM-DD.');
  // As a result that holds what this model may not have: its words are code's, but they tell what is in the calendar.
  if (!ctx.mayRead('calendar'))
    return {
      output: leftOutFor(['calendar'], ctx.model ?? 'this model', 'free time is worked out from'),
      summary: 'left out',
    };
  const to = new Date(new Date(from).setDate(new Date(from).getDate() + a.days)).getTime();
  const agenda = agendaNow({ from, to });
  if (!agenda) return refused(NO_CALENDAR, 'no calendar');
  return answer(freeTimes(agenda.meetings, { from, days: a.days, minutes: a.minutes, now }), a.minutes, agenda.looked);
}

/** A look-up: it only reads what the calendar source keeps, and its answer is code's. */
export const freeTimeTool = defineTool({
  name: 'free_time',
  description: `Finds when the owner is free, from their calendar: times of at least minutes, between ${DAY_STARTS}:00 and ${DAY_ENDS}:00, on days days from from (YYYY-MM-DD).`,
  schema: z.object({
    from: z.string().describe('The first day, YYYY-MM-DD'),
    days: z.number().int().min(1).max(MOST_DAYS).describe(`How many days, 1 to ${MOST_DAYS}`),
    minutes: z.number().int().min(15).max(600).describe('How long the time has to be'),
  }),
  risk: 'safe',
  traits: traitsFor({ planMode: 'hidden', readsOnly: () => true }),
  brings: () => QUAIL_SAID,
  label: (a) => `${a.from}, ${a.days} days, ${a.minutes} minutes`,
  run: async (a, ctx) => lookUp(a, ctx, Date.now()),
});
