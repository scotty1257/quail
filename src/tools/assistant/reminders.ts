import { z } from 'zod';
import {
  appleBrings,
  appleDraft,
  appleRefusal,
  daysAsked,
  dueSaid,
  EVENTS_SHOWN,
  eventsTold,
  FROM_THE_APPS,
  isNamed,
  looksUp,
  lookUpProblem,
  MARK,
  type OpenReminder,
  openReminders,
  PERMISSION_TIMEOUT_MS,
  REMINDERS_DESCRIPTION,
  REMINDERS_FIELDS,
  REMINDERS_SHOWN,
  type ReadAgenda,
  type RemindersArgs,
  readAgenda,
  remindersLabel,
  throughItsRow,
} from '../../apple';
import type { Kind } from '../../autonomy/kinds';
import { join, type Label, QUAIL_SAID } from '../../autonomy/label';
import { dayName, eventLine, type Occurrence, stampOf, titleText } from '../../calendar';
import { parseEffect, type Seen, see } from '../../store/assistant';
import { getDb } from '../../store/db';
import { firstLines } from '../../util/count';
import { isBlank, nameInOneLine, plainLine } from '../../util/text';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';

/**
 * Reminders and Calendar for a session of the assistant's: it can also tick off, move, and name a list. What it shows
 * has a number, and to change something the model gives that number, so what the owner is asked about is what quail
 * saw there and never what the model says it saw.
 */

/** An event with guests whose organiser AppleScript doesn't say. */
const INVITED: Label = { writers: ['event:unknown'], holds: { calendar: [] } };

/** The calendar or the list a look-up is to show alone. */
const onlyIn = (list: string | undefined): string | undefined => (list && !isBlank(list) ? list.trim() : undefined);

/** Something in one of the two apps, as far as it tells whether quail made it. */
interface Marked {
  kind: Kind;
  /** What ends its notes, or is its url. */
  mark: string;
  /** The app's id of it: `id` or `uid` in the receipt. */
  id: string;
  /** What a look-up tells of it. */
  title: string;
  place?: string;
  /** The name of its list or its calendar, which a look-up tells as well. */
  within: string;
}

/** What the receipts of both kinds keep, by the names either has for it. */
const MADE = z.union([
  z.object({ id: z.string(), name: z.string() }).transform(({ id, name }) => ({ id, title: name })),
  z
    .object({ uid: z.string(), title: z.string(), place: z.string() })
    .transform(({ uid, ...rest }) => ({ id: uid, ...rest })),
]);

/**
 * Whose words are in something that has quail's mark, or undefined when no row has such a key. They are those of the act
 * that made it, when its receipt names this very thing and nobody has written another title or place in it since, and
 * when its list or calendar has the name the act was made with: whoever shares one can call it anything. A mark by itself
 * can be copied by whoever sees it, so then they can be anybody's as well.
 */
function madeByQuail({ kind, mark, id, title, place, within }: Marked): Label | undefined {
  const start = mark.startsWith(MARK) ? mark.slice(MARK.length) : '';
  if (!/^[0-9a-f]{16}$/.test(start)) return;
  // 'g' comes after every digit a key can go on with.
  const made = parseEffect(getDb().prepare('SELECT * FROM effects WHERE key > ? AND key < ?').get(start, `${start}g`));
  if (!made) return;
  const from = join(made.control, made.content, { writers: made.control.writers, holds: { calendar: [] } });
  const ref: Partial<Marked> | undefined = MADE.safeParse(made.receipt?.ref).data;
  const isSame = ref?.id === id && ref.title === title && ref.place === place;
  const { list } = made.args;
  const isNamedSo = typeof list === 'string' && isNamed(within, list);
  const isIt = made.kind === kind && made.state === 'done' && isSame && isNamedSo;
  return isIt ? from : join(from, FROM_THE_APPS);
}

const reminderLabel = ({ id, title, mark, list }: OpenReminder): Label =>
  madeByQuail({ kind: 'reminder.add', mark, id, title, within: list }) ?? FROM_THE_APPS;

/** The id Calendar keeps an event under. That of its series would find the series, with the times of that. */
const idOf = ({ ownUid, uid }: Occurrence): string => ownUid ?? uid;

function eventLabel(event: Occurrence): Label {
  if (event.guests?.length) return INVITED;
  const { mark = '', title, place, calendar } = event;
  return madeByQuail({ kind: 'event.add', mark, id: idOf(event), title, place, within: calendar }) ?? FROM_THE_APPS;
}

function reminderSeen(r: OpenReminder): Seen {
  const data = { title: r.title, list: r.list, due: r.due ? stampOf(r.due) : null };
  return { what: 'reminder', external: r.id, label: reminderLabel(r), data };
}

/** Stands for guests that couldn't be read. Who moves the event looks for them again (MOVE_EVENT). */
const GUESTS_NOT_READ = -1;

function eventSeen(event: Occurrence): Seen {
  const { title, calendar, writable, allDay, start, end, date, guests } = event;
  return {
    ...{ what: 'event', external: idOf(event), label: eventLabel(event) },
    data: {
      ...{ title, calendar, allDay, repeats: date !== undefined, canChange: writable },
      start: allDay ? dayName(start) : stampOf(start),
      end: allDay ? dayName(new Date(end.getTime() - 1)) : stampOf(end),
      guests: guests ? guests.length : GUESTS_NOT_READ,
    },
  };
}

/** The labels of what a look-up tells, joined. That there is nothing is quail's own word. */
const bringing = ([first, ...others]: readonly Label[]): Label => (first ? join(first, ...others) : QUAIL_SAID);

async function listAnswer({ list }: RemindersArgs, ctx: ToolContext): Promise<ToolResult> {
  const only = onlyIn(list);
  const open = (await openReminders(ctx.signal)).filter((r) => !only || isNamed(r.list, only));
  const items = open.slice(0, REMINDERS_SHOWN).map(reminderSeen);
  const numbers = see(items, Date.now());
  const line = (r: OpenReminder, i: number) => {
    const due = dueSaid(r.due ? stampOf(r.due) : null);
    return `#${numbers[i]} ${titleText(r.title)}${due ? `, ${due}` : ''} (${nameInOneLine(r.list)})`;
  };
  const none = only ? `No open reminders in the list "${plainLine(only)}".` : 'No open reminders.';
  return {
    output: firstLines(open.map(line), REMINDERS_SHOWN, 'reminder').join('\n') || none,
    summary: `${open.length} open`,
    brings: bringing(items.map(({ label }) => label)),
  };
}

/** The agenda of one calendar. A title whose dates can't be worked out stays: nothing says which calendar it is in. */
const agendaIn = (agenda: ReadAgenda, calendar: string): ReadAgenda => ({
  ...agenda,
  events: agenda.events.filter((e) => isNamed(e.calendar, calendar)),
  moved: agenda.moved.filter(({ from }) => isNamed(from.calendar, calendar)),
});

async function eventsAnswer({ when, days, list }: RemindersArgs, ctx: ToolContext): Promise<ToolResult> {
  const asked = daysAsked(when, days);
  if ('problem' in asked) return { output: asked.problem, isError: true, brings: QUAIL_SAID };
  const all = await readAgenda(asked.range, { timeout: PERMISSION_TIMEOUT_MS, signal: ctx.signal, guests: true });
  const only = onlyIn(list);
  const agenda = only ? agendaIn(all, only) : all;
  const items = agenda.events.slice(0, EVENTS_SHOWN).map(eventSeen);
  const numbers = see(items, Date.now());
  const line = (e: Occurrence, i: number) => `#${numbers[i]} ${eventLine(e)} (calendar ${nameInOneLine(e.calendar)})`;
  const told = [
    ...items.map(({ label }) => label),
    ...agenda.moved.flatMap(({ from, to }) => [eventLabel(from), eventLabel(to)]),
    ...agenda.unreadable.map(() => FROM_THE_APPS),
  ];
  return { ...eventsTold(agenda, asked.which, agenda.events.map(line)), brings: bringing(told) };
}

/** What the owner is asked about, whole: which thing it is stands on no other line of the question. */
function cardText(a: RemindersArgs, ctx: ToolContext): string | undefined {
  const draft = appleDraft(a, ctx);
  if (!draft || 'problem' in draft) return;
  const { title, rows, body } = draft.shown;
  const lines = [title, ...rows.map(({ label, value }) => `${label}: ${value}`)];
  return [...lines, ...(body ? ['', body] : [])].join('\n');
}

/**
 * It has the name of the narrow one, so that prompts and saved calls go on working. What a rule for that name covers
 * doesn't grow with it: EffectDraft.asks.
 */
export const assistantRemindersTool = defineTool({
  name: 'reminders',
  description: [
    ...REMINDERS_DESCRIPTION,
    'action=done ticks off a reminder (id).',
    'action=move_event moves an event to another time (id, when, optional minutes).',
  ].join(' '),
  schema: z.object({
    action: z.enum(['add', 'list', 'done', 'events', 'add_event', 'move_event']),
    id: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('For done and move_event: the number that list or events shows, such as 12'),
    ...REMINDERS_FIELDS,
    notes: z.string().optional().describe('For add and add_event: more text'),
    place: z.string().optional().describe('For add_event: where it is'),
    list: z.string().optional().describe('A Reminders list or a calendar, by name. Leave it out for the usual one'),
  }),
  risk: (a) => (looksUp(a) ? 'safe' : 'write'),
  traits: traitsFor({ planMode: 'hidden', readsOnly: looksUp }),
  brings: appleBrings,
  label: remindersLabel,
  effect: appleDraft,
  refusal: appleRefusal,
  preview: async (a, ctx) => cardText(a, ctx),
  async run(a, ctx) {
    if (!looksUp(a)) return throughItsRow();
    if (process.platform !== 'darwin')
      return { output: 'Reminders and Calendar are only available on macOS.', isError: true };
    try {
      return a.action === 'list' ? await listAnswer(a, ctx) : await eventsAnswer(a, ctx);
    } catch (e) {
      return lookUpProblem(a, e, ctx.signal);
    }
  },
});
