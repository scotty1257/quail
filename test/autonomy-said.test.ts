import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildSync } from 'esbuild';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { KINDS, type Kind } from '../src/autonomy/kinds';
import type { Writer } from '../src/autonomy/label';
import type { GrantDraft } from '../src/autonomy/offer';
import { hasHidden, leftSaid, minutesSaid, waitSaid, whenSaid } from '../src/autonomy/said';
import {
  daySaid,
  didLines,
  doesSaid,
  grantSentence,
  MOST_PUT_AWAY,
  placeSaid,
  type Stage,
  stageSaid,
  stillAsks,
} from '../src/autonomy/words';
import { realTempDir } from './helpers';

const HOME = '/Users/me';
const ANA = 'ana@example.com';
/** Noon on 28 March 2027, by whatever clock the test runs on. */
const IN_MARCH = new Date(2027, 2, 28, 12).getTime();

afterEach(() => vi.unstubAllEnvs());

/** The start of a script that has a module of src/autonomy/ in it, for a process of its own. */
function scriptWith(module: string, code: string): string {
  const outfile = join(realTempDir('said'), 'said.mjs');
  const contents = `import * as said from './src/autonomy/${module}';\n${code}`;
  const resolveDir = join(import.meta.dirname, '..');
  buildSync({ stdin: { contents, resolveDir }, outfile, bundle: true, platform: 'node', format: 'esm' });
  return outfile;
}

describe('a time in words', () => {
  it('has its day, and its clock when one is given', () => {
    expect(whenSaid('2026-12-31 14:00')).toBe('Thursday 31 December 2026, 14:00');
    expect(whenSaid(' 2026-12-31T9:05:30 ')).toBe('Thursday 31 December 2026, 09:05');
    expect(whenSaid('2026-12-31 00:00')).toBe('Thursday 31 December 2026, 00:00');
    expect(whenSaid('2028-02-29')).toBe('Tuesday 29 February 2028');
  });

  it.each([
    '2026-02-30',
    '2026-02-29',
    '2026-13-01',
    '2026-00-10',
    '2026-01-00',
    '2026-01-01 24:00',
    '2026-01-01 12:60',
  ])('is nothing for %s, which does not exist', (when) => expect(whenSaid(when)).toBeUndefined());

  it.each(['', '3pm', 'tomorrow', '2026-12-31 14', '2026-12-31 14:00 or so', 'on 2026-12-31'])(
    'is nothing for "%s", which names no time',
    (when) => expect(whenSaid(when)).toBeUndefined(),
  );

  // The digest of a card covers these words, and the card is made in one process and answered in another.
  it('is the same whatever the language and the time zone of the process', { timeout: 60_000 }, () => {
    // In New York the clocks skip 02:30 on 14 March 2027.
    const times = ['2026-12-31 14:00', '2027-03-14 02:30', '2027-01-01', '2026-12-31 23:59:59'];
    const script = scriptWith('said', `console.log(JSON.stringify(${JSON.stringify(times)}.map(said.whenSaid)));`);
    for (const TZ of ['America/New_York', 'Asia/Tokyo', 'Pacific/Kiritimati']) {
      const env = { ...process.env, TZ, LC_ALL: 'de_DE.UTF-8', LANG: 'de_DE.UTF-8' };
      const { stdout, stderr } = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
      expect(JSON.parse(stdout || JSON.stringify(stderr)), TZ).toEqual([
        'Thursday 31 December 2026, 14:00',
        'Sunday 14 March 2027, 02:30',
        'Friday 1 January 2027',
        'Thursday 31 December 2026, 23:59',
      ]);
    }
  });
});

describe('a length in words', () => {
  it.each([
    [0, '0 minutes'],
    [1, '1 minute'],
    [45, '45 minutes'],
    [60, '1 hour'],
    [90, '1 hour 30 minutes'],
    [121, '2 hours 1 minute'],
    [1440, '1 day'],
    [2880, '2 days'],
    [1500, '25 hours'],
  ])('says %i minutes as "%s"', (minutes, words) => expect(minutesSaid(minutes)).toBe(words));

  it('says a wait in minutes when it is whole ones', () => {
    expect([600_000, 120_000, 90_000, 1000].map(waitSaid)).toEqual([
      '10 minutes',
      '2 minutes',
      '90 seconds',
      '1 second',
    ]);
  });

  it('counts down to 0:00 and stays there', () => {
    expect([582_000, 6100, 60_000, 1, 0, -5000].map(leftSaid)).toEqual([
      '9:42',
      '0:07',
      '1:00',
      '0:01',
      '0:00',
      '0:00',
    ]);
  });
});

it('finds what a name can hide', () => {
  const marks = [
    'a\nb',
    'a\tb',
    'a\rb',
    'a\x07',
    'evil\u202Etxt.sh',
    'a\u200Bb',
    'a\u2028b',
    'a\u2029b',
    'a\u{E0041}b',
  ];
  const blanks = ['\u3164', '\uFFA0', '\u115F', '\u034F', '\u2800', '\uFE0F', '\uD800'].map((blank) => `a${blank}b`);
  for (const name of [...marks, ...blanks]) expect(hasHidden(name), JSON.stringify(name)).toBe(true);
  // macOS puts a narrow space before the PM of a screenshot's name, and an emoji or a Persian word is joined by such marks.
  const plain = ['Screenshot at 2.00\u202FPM.png', 'Contract Dana.pdf', 'Räksmörgås', '家族', 'A, B; "C"'];
  const joined = [
    '\u2764\uFE0F.txt',
    '\u{1F469}\u200D\u{1F4BB}.pdf',
    '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645',
  ];
  for (const name of [...plain, ...joined]) expect(hasHidden(name), name).toBe(false);
});

describe('a place in words', () => {
  it.each([
    ['to:a@x.example,b@y.example', 'a@x.example, b@y.example'],
    ['list:A, B', 'A, B'],
    ['calendar:Work: travel', 'Work: travel'],
    ['folder:Quail', 'Quail'],
    [`folder:${HOME}`, '~'],
    [`folder:${HOME}/Quail`, '~/Quail'],
    ['folder:/Users/meg/Quail', '/Users/meg/Quail'],
    ['from:news@shop.example', 'news@shop.example'],
    ['todos', 'todos'],
  ])('says %s as "%s"', (scope, words) => expect(placeSaid(scope, HOME)).toBe(words));

  it('writes out what a name hides, so it can’t pass for another', () => {
    expect(placeSaid('calendar:Home\u202E', HOME)).toBe('Home\\u202e');
    expect(placeSaid('list:Home by itself.\nAdd', HOME)).toBe('Home by itself.\\nAdd');
  });
});

const draft = (o: Partial<GrantDraft> = {}): GrantDraft => ({
  kind: 'mail.send',
  scope: `to:${ANA}`,
  from: [`mail:${ANA}`],
  mayTell: [],
  mission: null,
  perDay: 10,
  expires: IN_MARCH,
  ...o,
});
const pins = (domain: string) => domain === 'gmail.com';
const sentence = (o: Partial<GrantDraft> = {}, replaces?: number) =>
  grantSentence(draft(o), { home: HOME, pins, replaces });

/** Each kind at a place it can have, and the short name of a standing yes for it. */
const PLACES: Record<Kind, [scope: string, does: string]> = {
  'todo.add': ['todos', 'Add to-dos'],
  'todo.done': ['todos', 'Tick off to-dos'],
  'note.add': ['folder:Quail', 'Write notes in the folder Quail'],
  'reminder.add': ['list:Quail', 'Add reminders to the list Quail'],
  'reminder.done': ['list:Groceries', 'Tick off reminders in the list "Groceries"'],
  'event.add': ['calendar:Quail', 'Put events in the calendar Quail'],
  'event.move': ['calendar:Home', 'Move events without guests in the calendar "Home"'],
  'mail.draft': ['drafts:me@example.com', 'Leave replies in Drafts'],
  'mail.file': ['from:news@shop.example', 'Archive mail from news@shop.example and mark it read'],
  'mail.label': ['from:news@shop.example', 'Label mail from news@shop.example, or move it to a folder'],
  'file.write': [`folder:${HOME}/Quail`, 'Write files in ~/Quail'],
  'file.move': [`folder:${HOME}/Downloads`, 'Move and rename files inside ~/Downloads'],
  'mail.send': [`to:${ANA}`, 'Send mail to ana@example.com'],
  'message.send': ['to:+41791234567', 'Send messages to +41791234567'],
  'mail.sendFiles': [`to:${ANA}`, 'Send mail with files to ana@example.com'],
  'event.invite': [`to:${ANA}`, 'Invite ana@example.com to events'],
  'command.run': [`folder:${HOME}/code`, 'Run commands in ~/code'],
  'memory.save': ['memory', 'Remember things'],
  'mission.start': ['missions', 'Start missions'],
  'skill.run': ['skill:hours#0123456789ab', 'Do the task hours#0123456789ab'],
  'skill.finish': ['skill:hours#0123456789ab', 'Finish the task hours#0123456789ab'],
};
const KIND_NAMES = Object.keys(PLACES) as Kind[];
/** The kinds that can have a standing yes at all. */
const GRANTABLE = KIND_NAMES.filter((kind) => KINDS[kind].tier !== 'ask');

describe('the sentence of a standing yes', () => {
  it.each(KIND_NAMES)('names %s and its place', (kind) => {
    const [scope, does] = PLACES[kind];
    expect(doesSaid({ kind, scope }, HOME)).toBe(does);
  });

  it('names no folder for quail’s own list of notes, which is where they go when there is no Mac', () => {
    expect(doesSaid({ kind: 'note.add', scope: 'notes' }, HOME)).toBe('Write notes');
  });

  // Whoever shares a calendar names it, and the owner agrees to a sentence with that name in it.
  it.each<[Kind, string]>([
    ['reminder.add', 'list'],
    ['reminder.done', 'list'],
    ['event.add', 'calendar'],
    ['event.move', 'calendar'],
    ['note.add', 'folder'],
  ])('shows for %s where the name of a %s begins and ends, unless it is quail’s own', (kind, what) => {
    const does = (name: string) => doesSaid({ kind, scope: `${what}:${name}` }, HOME);
    const start = `${does('Quail').slice(0, -'Quail'.length)}`;
    expect(start).toMatch(new RegExp(` the ${what} $`));
    const sentence = 'Quail, when only your words led to it: up to 1 a day. You can undo each one. Add to Quail';
    for (const name of ['Home', 'Home ', 'quail', sentence]) expect(does(name)).toBe(`${start}"${name}"`);
    expect(does('Home" by itself')).toBe(`${start}"Home\\" by itself"`);
    expect(does('Home\u202E')).toBe(`${start}"Home\\u202e"`);
  });

  it('has words for a kind that a newer quail wrote, so a list with one in it can still be shown', () => {
    for (const kind of ['mail.burn', 'toString'])
      expect(doesSaid({ kind, scope: 'to:x' }, HOME)).toBe(`Do something this quail doesn't know (${kind})`);
    expect(doesSaid({ kind: 'a\nb', scope: 'to:x' }, HOME)).toContain('(a\\nb)');
  });

  it.each(GRANTABLE)('says all of one for %s, and what still asks', (kind) => {
    const [scope, does] = PLACES[kind];
    const isUndone = KINDS[kind].tier === 'undo';
    const said = sentence({ kind, scope, from: isUndone ? 'anyone' : [], perDay: KINDS[kind].perDay });
    const who = isUndone ? 'whatever led to it' : 'when only your words led to it';
    const start = `${does} by itself, ${who}: up to ${KINDS[kind].perDay} a day, until 28 March 2027.`;
    const free = kind === 'mail.send' || kind === 'message.send' ? ' It may say when you are free.' : '';
    const end = isUndone
      ? 'You can undo each one.'
      : 'Each one waits 10 minutes first, or 2 minutes once quail has done it well for a while, so you can stop it.';
    expect(said).toBe(`${start}${free} ${end}`);

    const asks: Partial<Record<Kind, string>> = {
      'mail.file': `more than ${MOST_PUT_AWAY} at once, for mail that looked urgent, and for everyone else's mail.`,
      'mail.label': `more than ${MOST_PUT_AWAY} at once, for mail that looked urgent, and for everyone else's mail.`,
    };
    const [place, perDay] = [placeSaid(scope, HOME), KINDS[kind].perDay];
    expect(stillAsks(draft({ kind, scope, perDay }), HOME)).toBe(
      isUndone
        ? `It still asks for ${asks[kind] ?? `any other place, and after ${perDay} in a day.`}`
        : `It still asks when someone else's words led to it, when it might tell ${place} something they have not seen, when it has files, and when it goes to anyone else as well.`,
    );
  });

  it('names whose words may lead to it, and what quail can’t check about them', () => {
    expect(sentence()).toBe(
      "Send mail to ana@example.com by itself, when only your words or ana@example.com's led to it: up to 10 a day, until 28 March 2027. Quail can check that a mail comes from example.com, not which person there wrote it. It may say when you are free. Each one waits 10 minutes first, or 2 minutes once quail has done it well for a while, so you can stop it.",
    );
    const three = sentence({ from: [`mail:${ANA}`, 'mail:bob@example.com', 'mail:cy@shop.example'] });
    expect(three).toContain(
      "when only your words, ana@example.com's, bob@example.com's or cy@shop.example's led to it: up to",
    );
    expect(three).toContain('comes from example.com or shop.example, not which person');
  });

  it('writes out what the name of a writer hides', () => {
    const said = sentence({ from: ['mail:ana\u202E@example.com\u200B'] });
    expect(said).toContain("or ana\\u202e@example.com\\u200b's led to it");
    expect(said).toContain('comes from example.com\\u200b, not which person');
  });

  it('tells mail and messages from one address apart', () => {
    expect(sentence({ from: [`message:${ANA}`] })).toContain("only your words or ana@example.com's messages led to it");
    expect(sentence({ from: ['message:+41791234567'] })).toContain("only your words or +41791234567's led to it");
  });

  it('leaves that out where the provider vouches for the person', () => {
    expect(sentence({ from: ['mail:bob@gmail.com'] })).not.toContain('Quail can check');
    expect(sentence({ from: ['mail:bob@gmail.com', `mail:${ANA}`] })).toContain('comes from example.com, not');
    expect(sentence({ from: ['message:+41791234567'] })).not.toContain('Quail can check');
    // The part before the last @ is the sender's to choose.
    expect(sentence({ from: ['mail:"x@gmail.com"@evil.example'] })).toContain('comes from evil.example, not');
  });

  it('says that it may tell them what the calendar says', () => {
    expect(sentence({ mayTell: ['calendar'] })).toContain(
      ' It may say when you are free, and what your calendar says. Each one',
    );
  });

  it('says what it takes the place of', () => {
    expect(sentence({}, new Date(2026, 11, 24, 9).getTime())).toMatch(
      / so you can stop it\. This takes the place of what you allowed on 24 December 2026, and has all of it\.$/,
    );
  });

  // Two that read the same would let the owner agree to one and get the other.
  it('differs for any two that differ', () => {
    const phone: Writer = 'message:+41791234567';
    const words: Writer[][] = [[], [`mail:${ANA}`], [`message:${ANA}`], [`mail:${ANA}`, `message:${ANA}`], [phone]];
    const all = GRANTABLE.flatMap((kind) =>
      [PLACES[kind][0], ...(/^(todo|mail\.draft)/.test(kind) ? [] : [`${PLACES[kind][0]}x`])].flatMap((scope) =>
        (['anyone', ...words] as const).flatMap((from) =>
          ([[], ['calendar']] as const).flatMap((mayTell) =>
            [3, 4].flatMap((perDay) =>
              [IN_MARCH, IN_MARCH + 86_400_000].map((expires) =>
                draft({ kind, scope, from, mayTell, perDay, expires }),
              ),
            ),
          ),
        ),
      ),
    );
    expect(all.length).toBeGreaterThan(1000);
    expect(new Set(all.map((d) => grantSentence(d, { home: HOME, pins }))).size).toBe(all.length);
  });

  it('gives a day by this Mac’s clock', () => {
    vi.stubEnv('TZ', 'Asia/Tokyo');
    expect(daySaid(Date.UTC(2026, 11, 31, 16))).toBe('1 January 2027');
    vi.stubEnv('TZ', 'America/New_York');
    expect(daySaid(Date.UTC(2027, 0, 1, 4))).toBe('31 December 2026');
  });
});

describe('the stage of a standing yes', () => {
  const count = (times: number, days: number) => ({ times, days });
  const stage = (o: Partial<Stage>) => stageSaid({ tally: count(0, 0), anyModel: count(0, 0), model: 'm2', ...o });
  const at = new Date(2026, 11, 31, 9).getTime();

  it('is trusted after enough of them on enough days, and says what is still missing', () => {
    expect(stage({ tally: count(5, 3), anyModel: count(5, 3) })).toEqual({ stage: 'Trusted' });
    expect(stage({ tally: count(2, 1), anyModel: count(2, 1) })).toEqual({ stage: 'On trial, 2 of 5' });
    expect(stage({ tally: count(7, 2), anyModel: count(7, 2) })).toEqual({ stage: 'On trial, 2 of 3 days' });
  });

  it('says why it is on trial again', () => {
    expect(stage({ anyModel: count(9, 9) }).why).toBe('On trial again: quail now works with m2.');
    const setBack = (state: NonNullable<Stage['setBack']>['state']) => stage({ setBack: { state, at } }).why;
    expect(setBack('stopped')).toBe('On trial again since 31 December 2026: you stopped one.');
    expect(setBack('declined')).toBe('On trial again since 31 December 2026: you said no to one.');
    expect(setBack('edited')).toBe('On trial again since 31 December 2026: you changed one before it went.');
    expect(setBack('unknown')).toBe(
      'On trial again since 31 December 2026: quail could not tell whether one was done.',
    );
    expect(stage({ tally: count(5, 3), setBack: { state: 'stopped', at } })).toEqual({ stage: 'Trusted' });
  });
});

describe('what quail did by itself, for the summary', () => {
  const did = (id: number, kind: string, scope: string, count = 1) => ({ id, kind, scope, count, text: `Done ${id}.` });

  it('has a line for each thing that went out, and counts the rest by kind and place', () => {
    const rows = [
      did(1, 'mail.send', 'to:a@x.example'),
      did(2, 'mail.file', 'from:news@shop.example', 4),
      did(3, 'mail.send', 'to:a@x.example'),
      did(4, 'mail.file', 'from:news@shop.example', 2),
      did(5, 'mail.file', 'from:other@shop.example'),
      did(6, 'mail.label', 'from:other@shop.example'),
    ];
    expect(didLines(rows, HOME)).toEqual([
      { text: 'Done 1.', effects: [1] },
      { text: 'Archive mail from news@shop.example and mark it read: 6', effects: [2, 4] },
      { text: 'Done 3.', effects: [3] },
      { text: 'Archive mail from other@shop.example and mark it read: 1', effects: [5] },
      { text: 'Label mail from other@shop.example, or move it to a folder: 1', effects: [6] },
    ]);
  });

  it('gives what it can’t sort a line of its own', () => {
    expect(didLines([did(1, 'mail.burn', 'to:x')], HOME)).toEqual([{ text: 'Done 1.', effects: [1] }]);
    expect(didLines([], HOME)).toEqual([]);
  });
});

/** So the page can bundle the words, and a test or a second process gets the same answers. */
it('works from its arguments alone: the words and the rules load only each other and what is as pure', () => {
  const made = ['said', 'words', 'chance', 'standing', 'cover', 'starters'];
  const known = ['decide', 'grant', 'kinds', 'label', 'numbers', 'offer', 'record'];
  const loads = made.flatMap((name) =>
    [
      ...readFileSync(join(import.meta.dirname, '..', 'src', 'autonomy', `${name}.ts`), 'utf8').matchAll(
        /^(?:import|export)(?! type)[^;]*? from '([^']+)'/gm,
      ),
    ].map((m) => m[1]),
  );
  const allowed = [...made, ...known].map((name) => `./${name}`);
  expect([...new Set(loads.filter((module) => !allowed.includes(module)))].sort()).toEqual([
    '../mail/address',
    '../util/count',
    '../util/text',
  ]);
});
