import { z } from 'zod';
import {
  appleBrings,
  appleDraft,
  appleRefusal,
  bringing,
  daysAsked,
  EVENTS_SHOWN,
  eventFields,
  eventLabel,
  eventsTold,
  idOf,
  invitationsTo,
  isNamed,
  lengthSaid,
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
  spanAsked,
  startSaid,
  throughItsRow,
} from '../../apple';
import type { Span } from '../../autonomy/chance';
import type { EffectDraft } from '../../autonomy/effect';
import { type Label, QUAIL_SAID } from '../../autonomy/label';
import { dayName, eventLine, type Occurrence, stampOf } from '../../calendar';
import { type Seen, see } from '../../store/assistant';
import { firstLines } from '../../util/count';
import { inOneLine, isBlank, nameInOneLine, plainLine } from '../../util/text';
import { fileList } from '../expert';
import { keepReason } from '../kept';
import { tellable } from '../leftout';
import { defineTool, type ToolContext, type ToolResult, traitsFor } from '../registry';
import { filesNamed, MAIL_LOOKED_UP, mailDraft } from './mail';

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

/** The arguments of this tool: those of the narrow one's drafts, and whom an event is for. */
type WideArgs = RemindersArgs & { invite?: string[] };

/**
 * Whom a call invites, as it names them: one to an entry, or several with commas. A small model gives [] or [""] for
 * nobody, and a blank entry is none.
 */
const namesInvited = ({ invite }: { invite?: unknown }): string[] =>
  filesNamed(filesNamed(invite).flatMap((entry) => entry.split(/[,;\n]/)));

const invitesSomebody = (a: { action?: unknown; invite?: unknown }): boolean =>
  a.action === 'add_event' && namesInvited(a).length > 0;

/** The arguments of an invitation as its row keeps them: what inviteDraft() made of a call. */
export const INVITE_ROW = z.object({
  title: z.string().min(1),
  when: z.string(),
  minutes: z.number().optional(),
  place: z.string().optional(),
  notes: z.string().optional(),
  /** Addresses, each once, in lower case and in order. */
  invite: z.array(z.string()).min(1),
});
type InviteRow = z.infer<typeof INVITE_ROW>;

/** What an invitation tells the people it goes to, in rows of its card. Its mail has the same ones and no others. */
export function inviteTells({ when, minutes, place }: InviteRow): { span: Span; rows: EffectDraft['shown']['rows'] } {
  const span = spanAsked({ when, minutes });
  // Who gets it may live by another clock. A day is the same one on each.
  const zone = span.allDay ? '' : ` (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
  const rows = [
    { label: 'When', value: `${startSaid(span)}${zone}` },
    { label: 'How long', value: lengthSaid(span) },
    ...(place ? [{ label: 'Where', value: place }] : []),
  ];
  return { span, rows };
}

/**
 * The card of an invitation: who gets it, and all that it tells them. The performer makes it again from the row before
 * anything leaves (src/autonomy/perform/mail.ts).
 */
export function inviteShown(row: InviteRow): EffectDraft['shown'] {
  const { invite, title, notes } = row;
  return {
    title: `Invite ${invite.join(', ')}: ${title}`,
    rows: [{ label: 'To', value: invite.join(', ') }, ...inviteTells(row).rows],
    ...(notes && { body: notes }),
  };
}

/**
 * A mail to these people, for the mail tool's rules on who may get one. Its words are fixed and never sent: with the
 * invitation's own, a rule on the subject or the text of a mail could answer, and this tool has neither.
 */
export const inviteMail = (invite: readonly string[]) =>
  ({ action: 'send', to: invite.join(', '), subject: 'Invitation', text: 'Invitation' }) as const;

/**
 * What a call that invites people would do: a mail, to people as the mail tool has them, about an event as add_event has
 * it. It goes in no calendar: that is an add_event of its own, so a `list` isn't kept.
 */
function inviteDraft(a: WideArgs, ctx: ToolContext): EffectDraft | { problem: string } | undefined {
  const event = appleDraft({ ...a, list: undefined }, ctx);
  if (!event || 'problem' in event) return event;
  const names = namesInvited(a);
  // Said here, since the mail tool's own answer speaks of its cc.
  if (names.some((name) => name.toLowerCase() === 'all'))
    return { problem: 'invite takes each person by name or address, not "all".' };
  const mail = mailDraft(inviteMail(names), ctx);
  if (!mail || 'problem' in mail) return mail;
  const { scope, recipients } = mail;
  const { list: _, ...told } = event.args ?? {};
  const args = { ...told, invite: [...recipients] };
  const row = INVITE_ROW.parse(args);
  const shown = inviteShown(row);
  const before = invitedBefore(row, recipients);
  // A chat can have a stronger reason to ask, which takes the place of this one, so there the card has it too. A card
  // that waits is made again before its yes counts, and one with this row in it would end when the news changes.
  const rows = before && !ctx.background ? [...shown.rows, { label: INVITED_BEFORE, value: `${before}.` }] : shown.rows;
  // Nothing allows this kind, so it asks anyway: without `asks`, because it goes to other people (askForEffect).
  return { kind: 'event.invite', scope, recipients, args, shown: { ...shown, rows }, until: event.until, asks: before };
}

/** The row of a card that says who was invited before. It is for the owner alone: the mail doesn't have it. */
export const INVITED_BEFORE = 'Invited before';

/** The most earlier invitations that a card names: the newest. A reason is one line (inOrdinaryLine). */
const BEFORE_SAID = 2;

/**
 * How far apart two events of one title start when they are taken for one that was moved. Under a week, since what comes
 * each week is another event, and a warning on every card stops being read. A day less than that, for a week's one that
 * is a day early. Only the two events count and not today, so a card asks the same whenever it is looked at.
 */
const MOVED_WITHIN_MS = 6 * 24 * 3_600_000;

/**
 * Why to look twice at an invitation: some of these people were invited to an event of its title before, close to when
 * this one is (MOVED_WITHIN_MS), and will have both in their calendars. Without a full stop, as every reason is.
 * undefined when none was.
 */
function invitedBefore({ title, when }: InviteRow, people: readonly string[]): string | undefined {
  const start = spanAsked({ when }).start.getTime();
  const close = invitationsTo(title).filter((one) => Math.abs(one.start.getTime() - start) < MOVED_WITHIN_MS);
  const before = close.flatMap((one) => {
    const again = one.people.filter((address) => people.includes(address));
    return again.length ? [{ ...one, again }] : [];
  });
  const said = before.slice(-BEFORE_SAID).map(({ again, when: then, isSure }) => {
    const were = isSure ? `${again.length === 1 ? 'was' : 'were'} already invited` : 'may already have been invited';
    return `${again.join(', ')} ${were} for ${startSaid(spanAsked({ when: then }))}.`;
  });
  if (!said.length) return undefined;
  return plainLine([...said, said.length === 1 ? 'That invitation stays' : 'Those invitations stay'].join(' '));
}

/**
 * Why an invitation from a conversation with money records asks: with all that it would tell, since the yes is to that
 * text. keepReason speaks of text that is kept here, and this goes out.
 */
function inviteReason(a: WideArgs, ctx: ToolContext): string | undefined {
  if (!ctx.holdsMoney) return undefined;
  const text = [a.title, a.notes, a.place, a.when, ...namesInvited(a)].filter((one) => one?.trim()).join(', ');
  const goes = [
    `send “${inOneLine(text)}” from a conversation with your money records:`,
    'the invitation goes to other people, and other chats can read of it, also ones on hosted models',
  ].join(' ');
  const asks = (inviteDraft(a, ctx) as EffectDraft | undefined)?.asks;
  return asks ? `${goes}. ${asks}` : goes;
}

/** What a call would do (ToolDef.effect). A model that wants people told of a move hears that this doesn't do it. */
function draftOf(a: WideArgs, ctx: ToolContext): EffectDraft | { problem: string } | undefined {
  if (invitesSomebody(a)) return inviteDraft(a, ctx);
  if (!looksUp(a) && namesInvited(a).length)
    return { problem: 'invite is for action=add_event: a new event. Leave it out here.' };
  return appleDraft(a, ctx);
}

/** What the owner is asked about, whole: which thing it is stands on no other line of the question. */
function cardText(a: WideArgs, ctx: ToolContext): string | undefined {
  const draft = draftOf(a, ctx);
  if (!draft || 'problem' in draft) return;
  const { title, rows, body } = draft.shown;
  const lines = [title, ...rows.map(({ label, value }) => `${label}: ${value}`)];
  return [...lines, ...(body ? ['', body] : [])].join('\n');
}

/**
 * It has the name of the narrow one, so that prompts and saved calls go on working. What a rule for that name covers
 * doesn't grow with it: EffectDraft.asks.
 */
/** What a model hears that named people in a field this tool hasn't got. */
const INVITE_INSTEAD = [
  'Nothing was added. To invite people by mail, put them in invite: addresses, or names of people the user writes to.',
  'Otherwise leave this out.',
].join(' ');

export const assistantRemindersTool = defineTool({
  name: 'reminders',
  description: [
    ...REMINDERS_DESCRIPTION,
    'action=done ticks off a reminder (id).',
    'action=move_event moves an event to another time (id, when, optional minutes).',
  ].join(' '),
  schema: eventFields(
    {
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
      invite: z
        .preprocess(fileList, z.array(z.string()))
        .optional()
        .describe('For add_event: whom to invite by mail: addresses, or names of people the owner writes to'),
    },
    INVITE_INSTEAD,
  ),
  risk: (a) => (looksUp(a) ? 'safe' : 'write'),
  traits: traitsFor({ planMode: 'hidden', readsOnly: looksUp }),
  // An invitation leaves this machine once the owner says yes, as a mail does (src/tools/assistant/assistant.ts).
  sendsTo: (a) => (invitesSomebody(a) ? true : undefined),
  alwaysAsk(a, ctx) {
    if (looksUp(a)) return undefined;
    return invitesSomebody(a) ? inviteReason(a, ctx) : keepReason(ctx, a.title, a.notes, a.place, a.list, a.when);
  },
  // Whom the owner writes to is looked up for a name, as for a mail.
  brings: (a) => (invitesSomebody(a) ? MAIL_LOOKED_UP : appleBrings(a)),
  label: (a) => (invitesSomebody(a) ? `invite to ${remindersLabel(a)}` : remindersLabel(a)),
  effect: draftOf,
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
