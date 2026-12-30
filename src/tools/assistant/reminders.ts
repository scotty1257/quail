import { z } from 'zod';
import {
  appleBrings,
  appleDraft,
  appleRefusal,
  bringing,
  daysAsked,
  EVENTS_SHOWN,
  eventLabel,
  eventsTold,
  idOf,
  isNamed,
  looksUp,
  lookUpProblem,
  type OpenReminder,
  openReminders,
  PERMISSION_TIMEOUT_MS,
  REMINDERS_DESCRIPTION,
  REMINDERS_FIELDS,
  REMINDERS_SHOWN,
  type ReadAgenda,
  type RemindersArgs,
  readAgenda,
  reminderLabel,
  reminderLine,
  remindersLabel,
  throughItsRow,
} from '../../apple';
import { type Label, QUAIL_SAID } from '../../autonomy/label';
import { dayName, eventLine, type Occurrence, stampOf } from '../../calendar';
import { type Seen, see } from '../../store/assistant';
import { firstLines } from '../../util/count';
import { isBlank, nameInOneLine, plainLine } from '../../util/text';
import { keepReason } from '../kept';
import { tellable } from '../leftout';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';

/**
 * Reminders and Calendar for a session of the assistant's: it can also tick off, move, and name a list. What it shows
 * has a number, and to change something the model gives that number, so what the owner is asked about is what quail
 * saw there and never what the model says it saw.
 */

/** The calendar or the list a look-up is to show alone. */
const onlyIn = (list: string | undefined): string | undefined => (list && !isBlank(list) ? list.trim() : undefined);

function reminderSeen({ id, title, list, due, label }: OpenReminder & { label: Label }): Seen {
  return { what: 'reminder', external: id, label, data: { title, list, due: due ? stampOf(due) : null } };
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

async function listAnswer({ list }: RemindersArgs, ctx: ToolContext): Promise<ToolResult> {
  const only = onlyIn(list);
  const open = (await openReminders(ctx.signal)).filter((r) => !only || isNamed(r.list, only));
  const { told, leftOut } = tellable(
    open.map((r) => ({ ...r, label: reminderLabel(r) })),
    ctx,
    'reminder',
  );
  const items = told.slice(0, REMINDERS_SHOWN).map(reminderSeen);
  const numbers = see(items, Date.now());
  const lines = told.map((r, i) => `#${numbers[i]} ${reminderLine(r)} (${nameInOneLine(r.list)})`);
  const none = only ? `No open reminders in the list "${plainLine(only)}".` : 'No open reminders.';
  return {
    output: [...firstLines(lines, REMINDERS_SHOWN, 'reminder'), ...leftOut].join('\n') || none,
    summary: `${told.length} open`,
    brings: bringing(items),
  };
}

/** The agenda of one calendar. An event whose dates can't be worked out stays: one of its title may be in that one too. */
const agendaIn = (agenda: ReadAgenda, calendar: string): ReadAgenda => ({
  ...agenda,
  events: agenda.events.filter((e) => isNamed(e.calendar, calendar)),
  moved: agenda.moved.filter(({ from }) => isNamed(from.calendar, calendar)),
});

/** A line for each event, with a number for those that are shown. */
function numbered(events: Occurrence[]): string[] {
  const numbers = see(events.slice(0, EVENTS_SHOWN).map(eventSeen), Date.now());
  return events.map((e, i) => `#${numbers[i]} ${eventLine(e)} (calendar ${nameInOneLine(e.calendar)})`);
}

async function eventsAnswer({ when, days, list }: RemindersArgs, ctx: ToolContext): Promise<ToolResult> {
  const asked = daysAsked(when, days);
  if ('problem' in asked) return { output: asked.problem, isError: true, brings: QUAIL_SAID };
  const all = await readAgenda(asked.range, { timeout: PERMISSION_TIMEOUT_MS, signal: ctx.signal, guests: true });
  const only = onlyIn(list);
  const agenda = only ? agendaIn(all, only) : all;
  return eventsTold(agenda, asked.which, ctx, numbered);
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
  alwaysAsk: (a, ctx) => (looksUp(a) ? undefined : keepReason(ctx, a.title, a.notes, a.place, a.list, a.when)),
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
