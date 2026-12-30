import { z } from 'zod';
import {
  CANT_MOVE,
  changesLength,
  dueSaid,
  FIELD_END,
  isNamed,
  LINE_END,
  lengthSaid,
  MARK,
  type Move,
  momentArg,
  momentFrom,
  moveAsked,
  noteHtml,
  noteName,
  noteText,
  OWN_NOTES,
  osascript,
  PERMISSION_TIMEOUT_MS,
  placeShown,
  scriptFailure,
  seenEvent,
  seenReminder,
  spanAsked,
  startSaid,
} from '../../apple';
import { allDayEnd, fromStamp, stampOf } from '../../calendar';
import { addNote, deleteNote, getDb } from '../../store/db';
import { plainLine } from '../../util/text';
import type { Span } from '../chance';
import { type EffectRow, NotDone, type Performer, type Receipt } from '../effect';
import type { Kind } from '../kinds';
import { NUMBERS } from '../numbers';
import {
  ADD_EVENT,
  ADD_NOTE,
  ADD_REMINDER,
  DELETE_EVENT,
  DELETE_NOTE,
  DELETE_REMINDER,
  LOOK_FOR_EVENT,
  LOOK_FOR_NOTE,
  LOOK_FOR_REMINDER,
  MOVE_EVENT,
  TICK_REMINDER,
} from './applescript';
import { argsOf, refOf, refuseUnseen } from './quail';

/**
 * What quail does in Reminders, Calendar and Notes, through osascript. Each act is one script, which looks at the app
 * itself first and says in a word what it found. What came of one whose answer got lost is looked for by the mark that
 * quail left in it, and Undo touches only what is still as the receipt has it.
 */

type AppName = 'Reminders' | 'Calendar' | 'Notes';

/** How long osascript gets to say what came of an act, and to look for it (runEffect gives that 30 s). */
const LOOK_TIMEOUT_MS = 25_000;
/** More than osascript's own limit, whose error says which app didn't answer. */
const takes = () => ({ ms: PERMISSION_TIMEOUT_MS + 10_000 });

/** What a script answers: a word, and what goes with it. */
interface Answer {
  word: string;
  rest: string[];
}

/** An answer with more than a word ends with a field that says nothing (answerWith in applescript.ts). */
function answerFrom(printed: string): Answer {
  const [word, ...rest] = printed.split(FIELD_END);
  return { word, rest: rest.slice(0, -1) };
}

/** Where the owner lets quail use an app. Calendar asks for two permissions. */
const permissionIn = (app: AppName): string =>
  `System Settings, Privacy & Security, Automation${app === 'Calendar' ? ', and under Calendars there too' : ''}`;

/** What went wrong with a script, as the owner reads it: NotDone when it can't have done anything. */
function whatFailed(app: AppName, e: unknown): Error {
  if (e instanceof NotDone) return e;
  const { code, syscall } = e as NodeJS.ErrnoException;
  if (syscall?.startsWith('spawn')) return new NotDone(`Quail couldn't start osascript (${code}).`);
  const { why, said } = scriptFailure(e);
  if (why === 'not allowed')
    return new NotDone(`Quail isn't allowed to use ${app}. Turn it on in ${permissionIn(app)}, then press Ask again.`);
  // Its limit is up, or whoever waited for it has stopped it.
  if (why === 'late' || (e as Error).name === 'AbortError') return new Error(`${app} didn't answer in time.`);
  return new Error(`${app} error: ${said}`);
}

/** Runs a script of applescript.ts. The first argument is a word it leaves alone, as osascript takes a dash there. */
async function printed(
  app: AppName,
  script: string,
  args: string[],
  limit: { timeout: number; signal?: AbortSignal },
): Promise<string> {
  try {
    return await osascript(script, { args: ['go', ...args], ...limit });
  } catch (e) {
    throw whatFailed(app, e);
  }
}

/** Acts, or takes something back. */
const tell = async (app: AppName, script: string, args: string[], signal?: AbortSignal): Promise<Answer> =>
  answerFrom(await printed(app, script, args, { timeout: PERMISSION_TIMEOUT_MS, signal }));

const lookIn = async (app: AppName, script: string, args: string[]): Promise<Answer> =>
  answerFrom(await printed(app, script, args, { timeout: LOOK_TIMEOUT_MS }));

/** Where an act was to land: what one is called there, and the name that was asked for. */
interface Place {
  app: AppName;
  one: 'list' | 'calendar' | 'folder';
  name: string;
}

/** Why nothing was done, by the word of a script's answer. Whatever else a script says is no sign that nothing was. */
const ANSWERS: Readonly<Record<string, (place: Place, rest: string[]) => string>> = {
  'no place': ({ app, one, name }) => `There is no ${one} called "${placeName(name)}" in ${app}.`,
  'two places': ({ one, name }) =>
    `You have two ${one}s called "${placeName(name)}", so quail can't tell which one is meant. Rename one of them.`,
  'no calendar': () => 'The Calendar app has no calendar that can be changed.',
  'read only': ({ name }) => CANT_MOVE.readOnly(name),
  'due then': (_, [due = '']) => {
    const when = dueSaid(stampFrom(due));
    return when ? `It is due at another time now: ${when}.` : 'It has no time any more.';
  },
  shared: ({ one, name }) =>
    `The ${one} ${placeShown(name)} is shared with others, so quail doesn't write there. Stop sharing it, or rename it.`,
  gone: () => "It isn't there any more.",
  'ticked already': () => 'It is ticked off already.',
  renamed: (_, [name = '']) => `It has another name now: "${placeName(name)}".`,
  guests: () => CANT_MOVE.guests,
  repeats: () => CANT_MOVE.repeats,
  there: () => CANT_MOVE.there,
  changed: (_, [start = '', howLong]) =>
    `The event has changed since quail looked at it. It is now on ${momentSaid(start, howLong === 'all day')}.`,
};

/** A name within quotation marks of a sentence that has them for every name, quail's own too. */
const placeName = (name: string): string => plainLine(name).replaceAll('"', '\\"');

const hasSentence = (word: string): boolean => Object.hasOwn(ANSWERS, word);

/** For an answer that isn't the one an act was to give. A word nobody knows leaves open what came of it. */
function unlessDone({ word, rest }: Answer, place: Place): Error {
  if (hasSentence(word)) return new NotDone(ANSWERS[word](place, rest));
  return new Error(`${place.app} gave an answer that quail doesn't know.`);
}

/** A time a script printed, as a receipt says it. */
function momentSaid(moment: string, allDay = false): string {
  const start = momentFrom(moment);
  return start ? startSaid({ allDay, start, end: start }) : 'another day';
}

/** The same for the receipt's own keeping; null for none. */
const stampFrom = (moment: string): string | null => {
  const at = momentFrom(moment);
  return at ? stampOf(at) : null;
};

/** The time a receipt keeps, for a script. */
function argFrom(stamp: string): string {
  const at = fromStamp(stamp);
  if (!at) throw new Error("Quail can't read what it did.");
  return momentArg(at);
}

/** The words in an event or a reminder by which quail finds it again. */
const markOf = (e: EffectRow): string => `${MARK}${e.key.slice(0, 16)}`;

/** Quail makes the place it calls its own, and no other. */
const mayMake = (name: string): string => (name === NUMBERS.own ? 'make' : '');

/** A span for a script. A whole day ends with its last second there: the next midnight can make Calendar take two. */
const spanArgs = ({ allDay, start, end }: Span): [start: string, end: string] => [
  momentArg(start),
  momentArg(allDay ? new Date(end.getTime() - 1000) : end),
];
const howLong = (allDay: boolean): string => (allDay ? 'all day' : 'timed');

/** The end of a sentence whose last words may have one already. */
const ended = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/**
 * What a place that was found is called in a receipt. One that was asked for and has another name by now keeps the first:
 * the row says whose words that is, and whoever shares the place can have chosen the new one.
 */
const nameFor = (found: string, asked: string): string => (asked && !isNamed(found, asked) ? asked : found);

/** Said when quail made the place, and only then. */
const madeSaid = (made: string, { one, name }: Omit<Place, 'app'>): string =>
  made === 'made' ? ` Made the ${one} ${placeShown(name)}, because there was none.` : '';

/** 'changed' for whatever isn't as quail left it, and isn't as it was before either. */
const undone = (answer: Answer, app: AppName, back: readonly string[]): 'undone' | 'changed' => {
  if (back.includes(answer.word)) return 'undone';
  if (hasSentence(answer.word)) return 'changed';
  throw new Error(`${app} gave an answer that quail doesn't know.`);
};

const ADDED_REMINDER = z.object({
  id: z.string(),
  name: z.string(),
  body: z.string(),
  at: z.string().nullable(),
  list: z.string(),
});

function reminderReceipt([made, id, name, body, due, list, listName]: string[]): Receipt {
  const at = stampFrom(due);
  const when = at ? `, ${momentSaid(due)}` : '';
  return {
    text: `Added to the list ${placeShown(listName)}: ${ended(plainLine(name) + when)}${madeSaid(made, { one: 'list', name: listName })}`,
    ref: { id, name, body, at, list } satisfies z.infer<typeof ADDED_REMINDER>,
  };
}

const ADD_REMINDER_CALL = z.object({
  title: z.string().min(1),
  when: z.string().optional(),
  notes: z.string().optional(),
  list: z.string().min(1).optional(),
});

/** The reminder of a row, as the scripts take it. */
function reminderOf(e: EffectRow) {
  const { title, when, notes = '', list = '' } = argsOf(ADD_REMINDER_CALL, e);
  const due = when ? momentArg(spanAsked({ when }).start) : '';
  return { title, body: [notes, markOf(e)].filter(Boolean).join('\n\n'), due, list };
}

const reminderAdd: Performer = {
  takes,
  async act(e, { signal }) {
    const { title, body, due, list } = reminderOf(e);
    refuseUnseen(`${title}\n${body}\n${list}`);
    const answer = await tell('Reminders', ADD_REMINDER, [list, mayMake(list), title, body, due], signal);
    if (answer.word !== 'added') throw unlessDone(answer, { app: 'Reminders', one: 'list', name: list });
    return reminderReceipt(answer.rest);
  },
  // Its receipt has what quail wrote, not what is there by now: else what the owner has changed since would pass for
  // quail's own, and Undo would delete it.
  async look(e) {
    const { title, body, due, list } = reminderOf(e);
    const { word, rest } = await lookIn('Reminders', LOOK_FOR_REMINDER, [markOf(e)]);
    if (word !== 'added') return word === 'none' ? 'no' : 'unsure';
    const [id, listId, listName] = rest;
    return reminderReceipt(['', id, title, body, due, listId, nameFor(listName, list)]);
  },
  async undo(e) {
    const { id, name, body, at, list } = refOf(ADDED_REMINDER, e);
    const args = [id, name, body, at === null ? '' : argFrom(at), list];
    return undone(await tell('Reminders', DELETE_REMINDER, args), 'Reminders', ['deleted', 'gone']);
  },
};

/**
 * Reminders has no word for one that repeats: it shows by there being a next one after the tick. Whoever looks later
 * can't tell that one from another reminder of the same name (`maybe`). Undo would leave either beside the old one.
 */
const REPEATS = {
  yes: {
    word: 'ticked, and there is the next one',
    said: ' It repeats, so the next one is on the list.',
    stays: 'It repeats, and Reminders has made the next one. Change it there.',
  },
  maybe: {
    word: 'ticked, and another is open',
    said: ' Another one of that name is open, so it may repeat.',
    stays: 'Another one of that name was open afterwards, so it may repeat. Change it in Reminders.',
  },
} as const;

const TICKED_OFF = z.object({
  id: z.string(),
  name: z.string(),
  list: z.string(),
  repeats: z.enum(['yes', 'maybe']).optional(),
});
const BY_NUMBER = z.object({ id: z.int(), when: z.string().optional(), minutes: z.number().optional() });

/** The arguments of TICK_REMINDER behind its first, for a reminder as the look-up showed it. */
const tickArgs = ({ external, data }: ReturnType<typeof seenReminder>): string[] => [
  ...[external, data.title, data.list, data.due === null ? '' : argFrom(data.due)],
];

const reminderDone: Performer = {
  takes,
  async act(e, { signal }) {
    const found = seenReminder(argsOf(BY_NUMBER, e).id);
    const { external, data } = found;
    const answer = await tell('Reminders', TICK_REMINDER, ['tick', ...tickArgs(found)], signal);
    const ref = { id: external, name: data.title, list: data.list };
    if (answer.word === 'ticked') return tickedReceipt(ref);
    if (answer.word === REPEATS.yes.word) return tickedReceipt({ ...ref, repeats: 'yes' });
    throw unlessDone(answer, { app: 'Reminders', one: 'list', name: data.list });
  },
  async look(e) {
    const found = seenReminder(argsOf(BY_NUMBER, e).id);
    const { external, data } = found;
    const { word } = await lookIn('Reminders', TICK_REMINDER, ['look', ...tickArgs(found)]);
    const ref = { id: external, name: data.title, list: data.list };
    if (word === 'ticked already') return tickedReceipt(ref);
    if (word === REPEATS.maybe.word) return tickedReceipt({ ...ref, repeats: 'maybe' });
    // Open at another time, it can be the next one of a reminder that repeats.
    return word === 'open' ? 'no' : 'unsure';
  },
  async undo(e) {
    const { id, name, list, repeats } = refOf(TICKED_OFF, e);
    if (repeats) throw new Error(REPEATS[repeats].stays);
    return undone(await tell('Reminders', TICK_REMINDER, ['untick', id, name, list, '']), 'Reminders', ['reopened']);
  },
};

function tickedReceipt(ref: z.infer<typeof TICKED_OFF>): Receipt {
  const said = `Ticked off in the list ${placeShown(ref.list)}: ${ended(plainLine(ref.name))}`;
  return { text: ref.repeats ? said + REPEATS[ref.repeats].said : said, ref };
}

const TIMES = z.object({ start: z.string(), end: z.string() });

const ADDED_EVENT = TIMES.extend({
  uid: z.string(),
  calendar: z.string(),
  title: z.string(),
  place: z.string(),
  notes: z.string(),
  allDay: z.boolean(),
});

const ADD_EVENT_CALL = z.object({
  title: z.string().min(1),
  when: z.string(),
  minutes: z.number().optional(),
  place: z.string().optional(),
  notes: z.string().optional(),
  list: z.string().min(1).optional(),
});

/** A span as receipts and the inbox have it: a whole day ends at the midnight after it, however Calendar ends it. */
const timesOf = ({ start, end }: Span) => ({ start: stampOf(start), end: stampOf(end) });

function spanFrom(startsAt: string, endsAt: string, allDay: boolean): Span {
  const start = momentFrom(startsAt);
  const end = momentFrom(endsAt) ?? start;
  if (!start || !end) throw new Error("Calendar gave a time that quail can't read.");
  return { allDay, start, end: allDay ? allDayEnd({ start, end }) : end };
}

function eventReceipt(
  allDay: boolean,
  [made, uid, calendar, title, startsAt, endsAt, place, notes]: string[],
): Receipt {
  const span = spanFrom(startsAt, endsAt, allDay);
  const said = `${plainLine(title)}, ${startSaid(span)}, ${lengthSaid(span)}.`;
  return {
    text: `Added to the calendar ${placeShown(calendar)}: ${said}${madeSaid(made, { one: 'calendar', name: calendar })}`,
    ref: { uid, calendar, title, place, notes, allDay, ...timesOf(span) } satisfies z.infer<typeof ADDED_EVENT>,
  };
}

/** The event of a row. */
function eventOf(e: EffectRow) {
  const { title, when, minutes, place = '', notes = '', list = '' } = argsOf(ADD_EVENT_CALL, e);
  return { title, place, notes, list, span: spanAsked({ when, minutes }) };
}

const eventAdd: Performer = {
  takes,
  async act(e, { signal }) {
    const { title, place, notes, list, span } = eventOf(e);
    refuseUnseen(`${title}\n${place}\n${notes}\n${list}`);
    const what = [title, place, notes, markOf(e), ...spanArgs(span), howLong(span.allDay)];
    const answer = await tell('Calendar', ADD_EVENT, [list, mayMake(list), ...what], signal);
    if (answer.word !== 'added') throw unlessDone(answer, { app: 'Calendar', one: 'calendar', name: list });
    return eventReceipt(span.allDay, answer.rest);
  },
  // Its receipt has what quail wrote, as a reminder's does.
  async look(e) {
    const { title, place, notes, list, span } = eventOf(e);
    const { word, rest } = await lookIn('Calendar', LOOK_FOR_EVENT, [markOf(e)]);
    if (word !== 'added') return word === 'none' ? 'no' : 'unsure';
    const [uid, calendar] = rest;
    return eventReceipt(span.allDay, ['', uid, nameFor(calendar, list), title, ...spanArgs(span), place, notes]);
  },
  async undo(e) {
    const { uid, calendar, title, place, notes, start, end, allDay } = refOf(ADDED_EVENT, e);
    const args = [uid, calendar, title, place, notes, argFrom(start), argFrom(end), howLong(allDay)];
    return undone(await tell('Calendar', DELETE_EVENT, args), 'Calendar', ['deleted', 'gone']);
  },
};

const MOVED_EVENT = z.object({
  uid: z.string(),
  calendar: z.string(),
  allDay: z.boolean(),
  from: TIMES,
  to: TIMES,
});

/** The event of a row, and where it goes. */
function moveOf(e: EffectRow): { uid: string; calendar: string; title: string; move: Move } {
  const { id, when, minutes } = argsOf(BY_NUMBER, e);
  const found = seenEvent(id);
  const { calendar, title } = found.data;
  return { uid: found.external, calendar, title, move: moveAsked(found, { when, minutes }) };
}

function movedReceipt({ uid, calendar, title, move }: ReturnType<typeof moveOf>): Receipt {
  const { from, to } = move;
  const [name, where] = [plainLine(title) || '(no title)', placeShown(calendar)];
  const length = changesLength(move) ? lengthSaid(to) : undefined;
  const stays = from.start.getTime() === to.start.getTime();
  const text = stays
    ? `Changed in the calendar ${where}: ${name}, ${startSaid(to)}, now ${length}.`
    : `Moved in the calendar ${where}: ${name}, from ${startSaid(from)} to ${startSaid(to)}${length ? `, ${length}` : ''}.`;
  return {
    text,
    ref: { uid, calendar, allDay: to.allDay, from: timesOf(from), to: timesOf(to) } satisfies z.infer<
      typeof MOVED_EVENT
    >,
  };
}

/** The arguments of MOVE_EVENT behind its first. */
const moveArgs = ({ uid, calendar, title, move: { from, to } }: ReturnType<typeof moveOf>): string[] => [
  ...[calendar, uid, ...spanArgs(from), ...spanArgs(to), howLong(to.allDay), title],
];

const eventMove: Performer = {
  takes,
  async act(e, { signal }) {
    const asked = moveOf(e);
    const answer = await tell('Calendar', MOVE_EVENT, ['move', ...moveArgs(asked)], signal);
    if (answer.word !== 'moved') throw unlessDone(answer, { app: 'Calendar', one: 'calendar', name: asked.calendar });
    return movedReceipt(asked);
  },
  async look(e) {
    const asked = moveOf(e);
    const { word } = await lookIn('Calendar', MOVE_EVENT, ['look', ...moveArgs(asked)]);
    if (word === 'there') return movedReceipt(asked);
    return word === 'as before' ? 'no' : 'unsure';
  },
  async undo(e) {
    const { uid, calendar, allDay, from, to } = refOf(MOVED_EVENT, e);
    const times = [to.start, to.end, from.start, from.end].map(argFrom);
    const answer = await tell('Calendar', MOVE_EVENT, ['back', calendar, uid, ...times, howLong(allDay), '']);
    return undone(answer, 'Calendar', ['moved', 'there']);
  },
};

/** A note goes to one of two places, by the scope of its row. */
type NoteAdd = Required<Pick<Performer, 'act' | 'look' | 'undo'>>;

const ADDED_NOTE = z.object({ id: z.string(), folder: z.string(), text: z.string(), copy: z.int() });
const ADD_NOTE_CALL = z.object({ title: z.string().optional(), text: z.string().min(1) });

const noteOf = (e: EffectRow): string => {
  const { title, text } = argsOf(ADD_NOTE_CALL, e);
  return noteText(text, title);
};

/** The note in quail's own list that a row has put there, by its text and since the yes to it. */
function ownNote({ decided, made }: EffectRow, note: string): number | undefined {
  const since = decided ?? made;
  const copy = getDb().prepare('SELECT id FROM notes WHERE text = ? AND created >= ? ORDER BY id').get(note, since);
  return copy && Number(copy.id);
}

/** SQLite gives the number of a note that was deleted to a new one, so a number alone could be the owner's own. */
function deleteOwnNote(id: number, note: string): 'undone' | 'changed' {
  const copy = getDb().prepare('SELECT text FROM notes WHERE id = ?').get(id);
  if (copy && copy.text !== note) return 'changed';
  deleteNote(id);
  return 'undone';
}

/** The folder a row is for, '' for the default one. The arguments don't say: it is the same call in a chat. */
const folderOf = ({ scope }: EffectRow): string => (scope === `folder:${NUMBERS.own}` ? NUMBERS.own : '');

function noteReceipt(e: EffectRow, [made, id, folderFound, folder, text]: string[]): Receipt {
  const note = noteOf(e);
  const folderName = nameFor(folderFound, folderOf(e));
  const copy = ownNote(e, note) ?? addNote(note); // by which `notes` finds it, whoever tells first that it is there
  const where = `Added to the folder ${placeShown(folderName)} in Notes: ${ended(noteName(note))}`;
  return {
    text: `${where} Quail's copy is note #${copy}.${madeSaid(made, { one: 'folder', name: folderName })}`,
    ref: { id, folder, text, copy } satisfies z.infer<typeof ADDED_NOTE>,
  };
}

/** Notes gives a note back with other white space than it was given. */
const inWords = (text: string): string => text.replace(/\s+/g, ' ').trim();

const inNotesApp: NoteAdd = {
  async act(e, { signal }) {
    const [note, folder] = [noteOf(e), folderOf(e)];
    refuseUnseen(note);
    const answer = await tell('Notes', ADD_NOTE, [folder, mayMake(folder), noteHtml(note)], signal);
    if (answer.word !== 'added') throw unlessDone(answer, { app: 'Notes', one: 'folder', name: folder });
    return noteReceipt(e, answer.rest);
  },
  async look(e) {
    const since = momentArg(new Date(e.decided ?? e.made));
    const answers = await printed('Notes', LOOK_FOR_NOTE, [since], { timeout: LOOK_TIMEOUT_MS });
    const found = answers.split(LINE_END).map(answerFrom);
    const it = found.find(({ word, rest }) => word === 'added' && inWords(rest[4] ?? '') === inWords(noteOf(e)));
    if (it) return noteReceipt(e, it.rest);
    // It has no mark: a new one with another text can be this one, with something typed into it since.
    return answers === 'none' ? 'no' : 'unsure';
  },
  async undo(e) {
    const { id, folder, text, copy } = refOf(ADDED_NOTE, e);
    const came = undone(await tell('Notes', DELETE_NOTE, [id, folder, text]), 'Notes', ['deleted', 'gone']);
    if (came === 'undone') deleteOwnNote(copy, noteOf(e));
    return came;
  },
};

const SAVED_NOTE = ADDED_NOTE.pick({ copy: true });

const savedReceipt = (copy: number, note: string): Receipt => ({
  text: `Saved note #${copy}: ${ended(noteName(note))}`,
  ref: { copy } satisfies z.infer<typeof SAVED_NOTE>,
});

/** Where there is no Mac, a note is in quail's own list alone. */
const inOwnList: NoteAdd = {
  async act(e) {
    const note = noteOf(e);
    refuseUnseen(note);
    return savedReceipt(addNote(note), note);
  },
  async look(e) {
    const note = noteOf(e);
    const copy = ownNote(e, note);
    return copy === undefined ? 'no' : savedReceipt(copy, note);
  },
  async undo(e) {
    return deleteOwnNote(refOf(SAVED_NOTE, e).copy, noteOf(e));
  },
};

const noteIn = ({ scope }: EffectRow): NoteAdd => (scope === OWN_NOTES ? inOwnList : inNotesApp);

const noteAdd: Performer = {
  takes,
  act: (e, o) => noteIn(e).act(e, o),
  look: (e) => noteIn(e).look(e),
  undo: (e) => noteIn(e).undo(e),
};

/** How the kinds of the three apps are done. */
export const APPLE = {
  'reminder.add': reminderAdd,
  'reminder.done': reminderDone,
  'event.add': eventAdd,
  'event.move': eventMove,
  'note.add': noteAdd,
} satisfies Partial<Record<Kind, Performer>>;
