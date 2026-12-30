/**
 * A stand-in for macOS's osascript, for the scripts of src/autonomy/perform/applescript.ts and those that read in
 * src/apple.ts. It knows a script by its first line, `-- quail:<name>`, and answers as Reminders, Calendar and Notes
 * would, from the JSON file that $QUAIL_FAKE_MAC names. No AppleScript runs, so what the real apps make of a script is
 * for the owner's tries alone. test/perform-apple.test.ts writes the file and starts this program (QUAIL_OSASCRIPT_BIN).
 *
 * `mode` in the file says what goes wrong, `only` with which script, and `once` that the next one of it goes right again:
 * - `hangs before`, `hangs after`: it doesn't answer for minutes, without having done it or after it did.
 * - `breaks after`: it did it, and then failed.
 * - `refused after`: the same, in the words an app has for what it won't have changed, which are like macOS's own.
 * - `refused half-way`: event.move changed one of the two times, and Calendar refused the other.
 * - `not allowed`: macOS's -1743.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

const file = process.env.QUAIL_FAKE_MAC;
const mac = JSON.parse(readFileSync(file, 'utf8'));
const [, , flag, script, ...given] = process.argv;
const name = /^-- quail:(\S+)\n/.exec(script)?.[1];
/** The ones that act get a word first, since osascript takes an argument that starts with a dash for an option. */
const isRead = ['events', 'reminders', 'reminders.usual'].includes(name);
const args = isRead ? given : given.slice(1);

const FIELD = '\u001f';
const ITEM = '\u001e';
/** More than a word: every field, and one behind them that keeps the space at the end of the last. */
const answer = (...fields) => [...fields, '.'].join(FIELD);
const newId = (kind) => `${kind}-${(mac.next = (mac.next ?? 0) + 1)}`;

/** The one of this name, or why there is none that quail can tell apart. */
function named(all, wanted) {
  const exact = all.filter((one) => one.name === wanted);
  const loose = wanted === 'Quail' ? [] : all.filter((one) => one.name.toLowerCase() === wanted.toLowerCase());
  const found = exact.length ? exact : loose;
  if (!found.length) return 'no place';
  return found.length > 1 ? 'two places' : found[0];
}

// Days and times are as the scripts write them: "2026,12,31,54000", the last one seconds since midnight.
const dayOf = (moment) => moment.split(',').slice(0, 3).join(',');
const at = (moment) => {
  const [year, month, day, seconds] = moment.split(',').map(Number);
  return new Date(year, month - 1, day, 0, 0, seconds);
};
const momentOf = (d) =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()].join();
function lastDayOf(from, to) {
  const last = dayOf(momentOf(new Date(at(to).getTime() - 1000)));
  return at(`${last},0`) < at(`${dayOf(from)},0`) ? dayOf(from) : last;
}
const isAt = (event, from, to, allDay) =>
  allDay
    ? dayOf(event.start) === dayOf(from) && lastDayOf(event.start, event.end) === lastDayOf(from, to)
    : event.start === from && event.end === to;

const listOf = (id) => mac.lists.find((list) => list.reminders.some((r) => r.id === id));
const reminderOf = (id) => listOf(id)?.reminders.find((r) => r.id === id);
const theList = (wanted) => (wanted ? named(mac.lists, wanted) : mac.lists[0]);
const reminderFacts = (r, list) => [r.id, r.name, r.body, r.due, list.id, list.name];

const openIn = (lists, fieldEnd, lineEnd) =>
  lists
    .flatMap((list) => list.reminders.map((r) => [r, list]))
    .filter(([r]) => !r.completed)
    .map(([r, list]) => [r.id, r.name, list.name, r.due, r.body].join(fieldEnd))
    .join(lineEnd);

const theCalendar = (wanted) =>
  wanted ? named(mac.calendars, wanted) : (mac.calendars.find((c) => c.writable) ?? 'no calendar');
const eventFacts = (e, calendar) => [e.uid, calendar.name, e.title, e.start, e.end, e.place, e.notes];

const TRASH = 'Recently Deleted';
const theFolder = (wanted) => (wanted ? named(mac.folders, wanted) : mac.folders[0]);
const folderOf = (id) => mac.folders.find((folder) => folder.notes.some((n) => n.id === id));
const noteFacts = (n, folder) => [n.id, folder.name, folder.id, n.text];
/** What Notes gives back of a body: the text, with the line end it puts behind each. */
const plain = (html) =>
  html
    .replaceAll('<br>', '')
    .replaceAll('</div>', '\n')
    .replace(/<[^>]*>/g, '')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');

const SCRIPTS = {
  events: (_from, _to, guests) =>
    mac.calendars
      .flatMap((c, i) =>
        c.events.map((e) => {
          const invited = e.guests.map(({ email, status }) => `${email}\u001c${status}`).join('\u001d');
          const mark = e.url.startsWith('quail://effect/') ? e.url : '';
          const about = [i + 1, c.name, c.writable ? '1' : '0', e.uid, e.allDay ? '1' : '0', e.start, e.end, e.rule];
          return [...about, '', guests === 'guests' ? invited : '?', mark, e.title, e.place].join(FIELD);
        }),
      )
      .join(ITEM),

  reminders: (...ends) => openIn(mac.lists, ...ends),
  'reminders.usual': (...ends) => openIn([theList('')], ...ends),

  'reminder.add'(wanted, mayMake, title, notes, due) {
    let [list, made] = [theList(wanted), ''];
    if (list === 'no place' && mayMake === 'make') {
      list = { id: newId('list'), name: wanted, reminders: [] };
      mac.lists.push(list);
      made = 'made';
    }
    if (typeof list === 'string') return list;
    const r = { id: newId('reminder'), name: title, body: notes, due, completed: false };
    list.reminders.push(r);
    return answer('added', made, ...reminderFacts(r, list));
  },

  'reminder.look'(mark) {
    const list = mac.lists.find((one) => one.reminders.some((r) => r.body.includes(mark)));
    if (!list) return 'none';
    return answer('added', list.reminders.find((r) => r.body.includes(mark)).id, list.id, list.name);
  },

  'reminder.delete'(id, title, notes, due, listId) {
    const [list, r] = [listOf(id), reminderOf(id)];
    if (!r) return 'gone';
    if (r.completed || r.name !== title || r.body !== notes || r.due !== due || list.id !== listId) return 'changed';
    list.reminders = list.reminders.filter((one) => one !== r);
    return 'deleted';
  },

  'reminder.tick'(doing, id, title, listName, due) {
    const [list, r] = [listOf(id), reminderOf(id)];
    if (!r || list.name !== listName) return 'gone';
    if (r.name !== title) return answer('renamed', r.name);
    if (doing === 'untick') {
      if (!r.completed) return 'reopened';
      r.completed = false;
      return 'reopened';
    }
    const isAnotherOpen = list.reminders.some((one) => one.name === title && !one.completed);
    if (r.completed) return doing === 'look' && isAnotherOpen ? 'ticked, and another is open' : 'ticked already';
    if (r.due !== due) return answer('due then', r.due);
    if (doing === 'look') return 'open';
    r.completed = true;
    if (!r.repeats) return 'ticked';
    list.reminders.push({ ...r, id: newId('reminder'), completed: false });
    return 'ticked, and there is the next one';
  },

  'event.add'(wanted, mayMake, title, place, notes, mark, from, to, length) {
    let [calendar, made] = [theCalendar(wanted), ''];
    if (calendar === 'no place' && mayMake === 'make') {
      calendar = { name: wanted, writable: true, events: [] };
      mac.calendars.push(calendar);
      made = 'made';
    }
    if (typeof calendar === 'string') return calendar;
    if (!calendar.writable) return 'read only';
    const about = { title, place, notes, url: mark, start: from, end: to, allDay: length === 'all day' };
    const e = { uid: newId('event'), ...about, rule: '', guests: [] };
    calendar.events.push(e);
    return answer('added', made, ...eventFacts(e, calendar));
  },

  'event.look'(mark) {
    const calendar = mac.calendars.find((one) => one.events.some((e) => e.url === mark));
    return calendar ? answer('added', calendar.events.find((e) => e.url === mark).uid, calendar.name) : 'none';
  },

  'event.delete'(uid, calendarName, title, place, notes, from, to, length) {
    const calendar = mac.calendars.find((c) => c.events.some((e) => e.uid === uid));
    const e = calendar?.events.find((one) => one.uid === uid);
    if (!e) return 'gone';
    const says = [calendar.name, e.title, e.place, e.notes, e.allDay ? 'all day' : 'timed'];
    const said = [calendarName, title, place, notes, length];
    const isSame = says.every((one, i) => one === said[i]) && isAt(e, from, to, e.allDay);
    if (!isSame || e.guests.length || e.rule) return 'changed';
    calendar.events = calendar.events.filter((one) => one !== e);
    return 'deleted';
  },

  'event.move'(doing, calendarName, uid, oldStart, oldEnd, newStart, newEnd, length, title) {
    const calendar = named(mac.calendars, calendarName);
    if (typeof calendar === 'string') return calendar;
    if (!calendar.writable) return 'read only';
    const e = calendar.events.find((one) => one.uid === uid);
    if (!e) return 'gone';
    if (e.guests.length) return 'guests';
    if (e.rule) return 'repeats';
    if (doing === 'move' && e.title.replace(/\s/g, '') !== title.replace(/\s/g, '')) return answer('renamed', e.title);
    const allDay = length === 'all day';
    if (e.allDay !== allDay) return answer('changed', e.start, e.allDay ? 'all day' : 'timed');
    if (isAt(e, newStart, newEnd, allDay)) return 'there';
    const isLater = at(newStart) > at(oldStart);
    const isHalfway = isLater ? isAt(e, oldStart, newEnd, allDay) : isAt(e, newStart, oldEnd, allDay);
    if (!isAt(e, oldStart, oldEnd, allDay) && !(doing === 'back' && isHalfway))
      return answer('changed', e.start, length);
    if (doing === 'look') return 'as before';
    const [first, second] = isLater ? [{ end: newEnd }, { start: newStart }] : [{ start: newStart }, { end: newEnd }];
    Object.assign(e, first, mode === 'refused half-way' ? {} : second);
    return 'moved';
  },

  'note.add'(wanted, mayMake, html) {
    let [folder, made] = [theFolder(wanted), ''];
    if (folder === 'no place' && mayMake === 'make') {
      folder = { id: newId('folder'), name: wanted, shared: false, notes: [] };
      mac.folders.push(folder);
      made = 'made';
    }
    if (typeof folder === 'string') return folder;
    if (wanted && folder.shared) return 'shared';
    const n = { id: newId('note'), text: plain(html), made: momentOf(new Date(mac.now ?? Date.now())) };
    folder.notes.push(n);
    return answer('added', made, ...noteFacts(n, folder));
  },

  'note.look'(since) {
    const found = mac.folders.flatMap((folder) =>
      folder.notes.filter((n) => at(n.made) >= at(since)).map((n) => answer('added', '', ...noteFacts(n, folder))),
    );
    return found.length ? found.join(ITEM) : 'none';
  },

  'note.delete'(id, folderId, text) {
    const folder = folderOf(id);
    const n = folder?.notes.find((one) => one.id === id);
    if (!n || folder.name === TRASH) return 'gone';
    if (folder.id !== folderId || n.text !== text) return 'changed';
    folder.notes = folder.notes.filter((one) => one !== n);
    let trash = mac.folders.find((one) => one.name === TRASH);
    if (!trash) mac.folders.push((trash = { id: 'trash', name: TRASH, shared: false, notes: [] }));
    trash.notes.push(n);
    return 'deleted';
  },
};

/** In one step, since the briefing asks two apps at once and the other one may be reading it. */
function save(what) {
  writeFileSync(`${file}.${process.pid}`, JSON.stringify(what));
  renameSync(`${file}.${process.pid}`, file);
}

function fail(said) {
  process.stderr.write(`0:1: execution error: ${said}\n`);
  process.exit(1);
}

/**
 * Nobody answers. Whoever asked has to stop this, and sees by `hangs` that it has come so far. A test that was itself
 * stopped can't, so it ends by itself long after any test has.
 */
function hang() {
  save({ ...mac, hangs: process.pid });
  setTimeout(() => process.exit(1), 120_000);
}

/** What it says when it fails after it did something. */
const FAILS_AFTER = {
  'breaks after': 'AppleEvent handler failed. (-10000)',
  'refused after': 'Access not allowed. (-10003)',
  'refused half-way': "Calendar got an error: Can't set start date of event 1. Access not allowed. (-10003)",
};

const mode = !mac.only || mac.only === name ? mac.mode : undefined;
if (mode && mac.once) mac.mode = undefined;
if (flag !== '-e' || !name || !Object.hasOwn(SCRIPTS, name)) fail(`no such script: ${name} (-2700)`);
if (!isRead && given[0] !== 'go') fail(`the first argument could be an option: ${given[0]} (-2700)`);
// Every value is an argument. One that is in the script as well was built into it, where it could be more than text.
if (given.some((value) => value.length > 11 && script.includes(value)))
  fail(`a value is in the script ${name} (-2700)`);
mac.asked = [...(mac.asked ?? []), name];
save(mac);
if (mode === 'not allowed') fail('Not authorized to send Apple events. (-1743)');
if (mode === 'hangs before') {
  hang();
} else {
  const said = SCRIPTS[name](...args);
  save(mac);
  if (Object.hasOwn(FAILS_AFTER, mode)) fail(FAILS_AFTER[mode]);
  if (mode === 'hangs after') hang();
  else process.stdout.write(`${mac.says ?? said}\n`);
}
