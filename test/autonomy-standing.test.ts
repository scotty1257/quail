import { describe, expect, it } from 'vitest';
import { type Call, type Decision, decide, type World } from '../src/autonomy/decide';
import type { Grant } from '../src/autonomy/grant';
import { KINDS, type Kind } from '../src/autonomy/kinds';
import { join, type Label, OWNER_SAID, others, UNLABELLED, unseenBy, type Writer } from '../src/autonomy/label';
import { type GrantDraft, offerFor, widened } from '../src/autonomy/offer';
import { OUTCOMES } from '../src/autonomy/outcomes';
import { type OwnPlaces, placeProblem, whyNoOffer } from '../src/autonomy/standing';
import { STARTERS } from '../src/autonomy/starters';
import { grantSentence } from '../src/autonomy/words';

/*
 * What the owner can be offered to allow: where, why not, how a new yes keeps what the old one gave, and what they can
 * allow before quail ever did it.
 */

/** Noon by whatever clock the test runs on, since a sentence has the day by it. */
const NOW = new Date(2026, 11, 27, 12).getTime();
const DAY = 24 * 3_600_000;
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';
const HOME = '/Users/me';
const OWN: OwnPlaces = { files: `${HOME}/Quail`, folders: [`${HOME}/Downloads`] };

const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
const PAGE: Label = { writers: ['site:evil.example'], holds: {} };
const MY_DAY: Label = { writers: ['owner'], holds: { calendar: [] } };

/** A mail to Ana. What it carries has the session's own label unless a case says otherwise. */
const call = (o: Partial<Call> = {}): Call => {
  const control = o.control ?? FROM_ANA;
  const mail = { kind: 'mail.send', scope: `to:${ANA}`, recipients: [ANA], mission: null, content: control };
  return { ...mail, ...o, control };
};

const world = (...grants: GrantDraft[]): World => ({
  now: NOW,
  running: true,
  grants: grants.map((g, i): Grant => ({ ...g, id: i + 1 })),
  used: () => 0,
  usedAll: 0,
  perDay: 40,
  stopped: () => false,
  trusted: () => false,
  holdMs: { trial: 1, trusted: 1 },
});
const ruleOf = (d: Decision) => (d.do === 'ask' ? d.rule : d.do);
/** What happens with a call while these are the standing yeses in force. */
const under = (c: Call, ...grants: GrantDraft[]) => ruleOf(decide(c, world(...grants)));

function offered(c: Call): GrantDraft {
  const draft = offerFor(c, NOW);
  if (!draft) throw new Error('this call has no offer');
  return draft;
}
const sentence = (d: GrantDraft) => grantSentence(d, { home: HOME, pins: () => false });

describe('a new standing yes', () => {
  const answersAna = offered(call());
  const card = call({ control: MY_DAY });

  it('keeps what the one before allowed, and adds what the card needs', () => {
    expect(under(call(), answersAna)).toBe('hold');
    expect(under(card, answersAna)).toBe('tells');
    const narrow = offered(card);
    expect(under(call(), narrow)).toBe('writers'); // alone it would take Ana's away
    const both = widened(narrow, answersAna);
    expect([under(call(), both), under(card, both)]).toEqual(['hold', 'hold']);
    expect(both).toMatchObject({ from: [`mail:${ANA}`], mayTell: ['calendar'], mission: null });
  });

  it('has the longer time and the higher count of the two', () => {
    const more = { ...answersAna, expires: NOW + 200 * DAY, perDay: 9 };
    const less = { ...answersAna, expires: NOW + DAY, perDay: 3 };
    for (const both of [widened(more, less), widened(less, more)])
      expect(both).toMatchObject({ expires: NOW + 200 * DAY, perDay: 9 });
    expect(widened({ ...answersAna, from: 'anyone' }, answersAna).from).toBe('anyone');
    expect(widened(answersAna, { ...answersAna, from: 'anyone' }).from).toBe('anyone');
  });

  it('takes nothing from one of another kind, place or mission, nor when there was none', () => {
    const narrow = offered(card);
    expect(widened(narrow)).toBe(narrow);
    expect(widened(narrow, { ...answersAna, kind: 'message.send' })).toBe(narrow);
    expect(widened(narrow, { ...answersAna, scope: `to:${BOB}` })).toBe(narrow);
    expect(widened(narrow, { ...answersAna, mission: 'm1' })).toBe(narrow);
    expect(widened({ ...narrow, mission: 'm1' }, answersAna).from).toEqual([]);
  });

  /** Everything a mail to Ana can have been led to by and can hold, of what matters to a standing yes. */
  const LABELS: Label[] = (
    [
      ['owner'],
      [`mail:${ANA}`],
      [`mail:${BOB}`],
      [`message:${ANA}`],
      [`mail:${ANA}`, `mail:${BOB}`],
      ['site:x.example'],
    ] as Writer[][]
  ).flatMap((writers) =>
    [{}, { calendar: [] }, { mail: [ANA] }, { mail: [] }, { calendar: [], mail: [ANA] }].map((holds) => ({
      writers,
      holds,
    })),
  );
  const CALLS = LABELS.map((control) => call({ control }));

  it('allows all that either did, and nothing that its sentence does not say', () => {
    let through = 0;
    for (const live of CALLS.flatMap((c) => offerFor(c, NOW - 20 * DAY) ?? []))
      for (const asked of CALLS.flatMap((c) => offerFor(c, NOW) ?? [])) {
        const both = widened(asked, live);
        const said = sentence(both);
        for (const c of CALLS) {
          const isDone = under(c, both) === 'hold';
          if (under(c, live) === 'hold' || under(c, asked) === 'hold') expect(isDone).toBe(true);
          if (!isDone) continue;
          through++;
          const writers = [...others(c.control), ...others(c.content)];
          const names = writers.map((w) => (w.startsWith('mail:') ? `${w.slice(5)}'s` : `${w.slice(8)}'s messages`));
          expect(names.filter((name) => !said.split(':')[0].includes(name))).toEqual([]);
          expect(unseenBy(c.content, c.recipients).filter((kind) => !said.includes(`your ${kind} says`))).toEqual([]);
        }
      }
    expect(through).toBeGreaterThan(1000);
  });
});

describe('where a standing yes can be', () => {
  const problem = (kind: string, scope: string, mission: string | null = null, own = OWN) =>
    placeProblem({ kind, scope, mission }, own);

  it.each([
    ['todo.add', 'todos'],
    ['todo.done', 'todos'],
    ['reminder.add', 'list:Quail'],
    ['reminder.done', 'list:Groceries'],
    ['event.add', 'calendar:Quail'],
    ['event.move', 'calendar:Home'],
    ['note.add', 'folder:Quail'],
    ['note.add', 'notes'],
    ['file.write', `folder:${HOME}/Quail`],
    ['file.move', `folder:${HOME}/Downloads`],
    ['mail.draft', 'drafts:me@example.com'],
    ['mail.file', 'from:news@shop.example'],
    ['mail.label', 'from:news@shop.example'],
    ['mail.send', `to:${ANA}`],
  ])('%s at %s', (kind, scope) => expect(problem(kind, scope)).toBeUndefined());

  it.each([
    ['reminder.add', 'list:default', 'who shares this list. By itself it only writes in the list Quail.'],
    ['reminder.add', 'list:Groceries', 'who shares this list. By itself it only writes in the list Quail.'],
    ['reminder.add', 'calendar:Quail', 'who shares this list'],
    ['event.add', 'calendar:default', 'who shares this calendar. By itself it only writes in the calendar Quail.'],
    ['event.add', 'calendar:Home', 'who shares this calendar'],
    ['event.add', 'calendar:quail', 'who shares this calendar'],
    ['note.add', 'folder:default', 'who shares this folder. By itself it only writes in the folder Quail.'],
    ['file.write', `folder:${HOME}/Documents`, 'before it writes outside its own folder'],
    ['file.write', `folder:${HOME}/Quail/mission`, 'before it writes outside its own folder'],
    ['file.move', `folder:${HOME}/Documents`, 'Add it to assistant.folders first'],
    ['file.move', `folder:${HOME}/Quail`, 'Add it to assistant.folders first'],
    ['mail.file', 'mailbox:me@example.com', 'puts away mail from several people'],
    ['mail.label', 'mailbox:me@example.com', 'puts away mail from several people'],
  ])('not %s at %s', (kind, scope, why) => expect(problem(kind, scope)).toContain(why));

  it('is below quail’s own folder for a mission alone, and nowhere that only looks like it', () => {
    const inMission = (folder: string, own?: OwnPlaces) => problem('file.write', `folder:${folder}`, 'm1', own);
    expect(inMission(`${HOME}/Quail/boiler`)).toBeUndefined();
    expect(inMission(`${HOME}/Quail/2026/boiler`)).toBeUndefined();
    expect(inMission(`${HOME}/Quail`)).toBeUndefined();
    for (const folder of [
      `${HOME}/Quail/../.ssh`,
      `${HOME}/Quail/boiler/..`,
      `${HOME}/Quail/./boiler`,
      `${HOME}/Quail//boiler`,
      `${HOME}/Quail/`,
      `${HOME}/Quail 2/boiler`,
      `${HOME}/Quailfeathers`,
      `${HOME}`,
      'Quail/boiler',
      '/etc',
    ])
      expect(inMission(folder), folder).toContain('outside its own folder');
    expect(problem('file.write', `list:${HOME}/Quail/boiler`, 'm1')).toContain('outside its own folder');
    for (const folder of ['/etc', ''])
      expect(inMission(folder, { files: '', folders: [] }), folder).toContain('outside its own folder');
    expect(problem('file.move', `folder:${HOME}/Quail/boiler`, 'm1')).toContain('assistant.folders');
  });

  // Rule E4 of spec-autonomy: a text goes without asking only where nobody else reads it, or to people it names.
  it('lets a new text by itself only into quail’s own places, to people it names, and into Drafts', () => {
    const scopes = ['Quail', 'default', 'Home'].flatMap((n) => [`list:${n}`, `calendar:${n}`, `folder:${n}`]);
    const places = [
      ...scopes,
      'todos',
      'notes',
      `folder:${HOME}/Quail`,
      `folder:${HOME}`,
      `to:${ANA}`,
      'drafts:me@x.y',
    ];
    const texts: Kind[] = ['reminder.add', 'event.add', 'note.add', 'file.write', 'mail.send', 'message.send'];
    const allowed = texts.flatMap((kind) =>
      places.flatMap((scope) => {
        const recipients = scope.startsWith('to:') ? [ANA] : [];
        const draft = offerFor(call({ kind, scope, recipients, control: OWNER_SAID }), NOW);
        return draft && !placeProblem(draft, OWN) ? [`${kind} ${scope}`] : [];
      }),
    );
    expect(allowed).toEqual([
      'reminder.add list:Quail',
      'event.add calendar:Quail',
      'note.add folder:Quail',
      'note.add notes',
      `file.write folder:${HOME}/Quail`,
      `mail.send to:${ANA}`,
      `message.send to:${ANA}`,
    ]);
  });
});

describe('a card with no standing yes to offer', () => {
  it.each<[string, Partial<Call>, string]>([
    [
      'a page led to it',
      { control: join(FROM_ANA, PAGE) },
      'Quail always asks when words from a web page (evil.example) led to it.',
    ],
    [
      'a page wrote what it carries',
      { content: PAGE },
      'Quail always asks when words from a web page (evil.example) led to it.',
    ],
    [
      'nobody knows who wrote it',
      { control: UNLABELLED },
      'Quail always asks when words from someone quail could not identify led to it.',
    ],
    [
      'it holds what she has not seen',
      { content: { writers: ['owner'], holds: { mail: [BOB], calendar: [] } } },
      'Quail always asks before it tells ana@example.com what is in your mail.',
    ],
    [
      'the one who gets it has a name that hides something',
      { recipients: [`${ANA}\u202E`], content: { writers: ['owner'], holds: { mail: [] } } },
      'Quail always asks before it tells ana@example.com\\u202e what is in your mail.',
    ],
    [
      'nobody is named who would get it',
      { kind: 'message.send', scope: 'chat:7', recipients: [] },
      "Quail always asks when it can't tell who would get this.",
    ],
    ['the kind always asks', { kind: 'mail.sendFiles' }, 'Quail always asks before this.'],
    ['nobody knows the kind', { kind: 'mail.burn' }, 'Quail always asks before this.'],
    [
      'the name of a page hides something',
      { control: { writers: ['app:a\u202Eb'], holds: {} } },
      'Quail always asks when words from an app on your screen (a\\u202eb) led to it.',
    ],
  ])('says why: %s', (_, o, why) => expect(whyNoOffer(call(o))).toBe(why));

  it('says so always, and never on one with an offer', () => {
    const writers: Writer[] = ['quail', `mail:${ANA}`, 'site:a.example', 'memory', 'unknown', 'event:x@y.example'];
    const holds = [
      {},
      { calendar: [] },
      { calendar: [ANA] },
      { mail: [] },
      { mail: [ANA] },
      { files: [], calendar: [] },
    ];
    const labels = writers.flatMap((w) => holds.map((h): Label => ({ writers: ['owner', w], holds: h })));
    const cards = Object.keys(KINDS).flatMap((kind) =>
      labels.flatMap((control) =>
        labels.flatMap((content) => [[], [ANA]].map((recipients) => call({ kind, control, content, recipients }))),
      ),
    );
    const wrong = cards.filter((c) => (offerFor(c, NOW) === undefined) !== (whyNoOffer(c) !== undefined));
    expect(wrong).toEqual([]);
    expect(cards.filter((c) => whyNoOffer(c)).length).toBeGreaterThan(1000);
    expect(cards.filter((c) => !whyNoOffer(c)).length).toBeGreaterThan(1000);
  });
});

describe('what can be allowed before quail ever did it', () => {
  const starter = (name: string) => {
    const found = STARTERS.find((s) => s.name === name);
    if (!found) throw new Error(`there is no starter ${name}`);
    return found;
  };
  /** What a starter gives, each as its sentence, or why it can't be given. */
  const given = (name: string, place?: string, address: string | undefined = 'Me@example.com') => {
    const grants = starter(name).grants(place, { now: NOW, own: OWN, address });
    return 'problem' in grants
      ? grants.problem
      : grants.map((g) => sentence(g).replace(/ You can undo each one\.$/, ''));
  };

  it('is a short list, what is ticked first', () => {
    expect(STARTERS.map((s) => [s.name, s.said, s.ticked, s.place])).toEqual([
      ['todos', 'Add and tick off to-dos', true, undefined],
      ['notes', 'Write notes in the folder Quail', true, undefined],
      ['reminders', 'Add reminders to the list Quail', true, undefined],
      ['events', 'Put events in the calendar Quail', true, undefined],
      ['drafts', 'Leave replies in Drafts', true, undefined],
      ['files', 'Keep files in ~/Quail', true, undefined],
      ['put-away', 'Archive mail from one sender', false, { label: 'Sender', typed: true }],
      ['label-mail', 'Label mail from one sender', false, { label: 'Sender', typed: true }],
      ['answer', 'Answer someone by itself', false, { label: 'Their address', typed: true }],
      ['tick', 'Tick off reminders', false, { label: 'List', typed: false }],
      ['move-events', 'Move events that have no guests', false, { label: 'Calendar', typed: false }],
    ]);
  });

  it('has every one that an outcome of setup names', () => {
    const names = STARTERS.map((s) => s.name);
    expect(OUTCOMES.flatMap((o) => o.starters).filter((name) => !names.includes(name))).toEqual([]);
  });

  it('gives exactly what it says', () => {
    const inAYear = 'until 27 December 2027.';
    expect(given('todos')).toEqual([
      `Add to-dos by itself, whatever led to it: up to 60 a day, ${inAYear}`,
      `Tick off to-dos by itself, whatever led to it: up to 60 a day, ${inAYear}`,
    ]);
    const one = (does: string, perDay: number) => [
      `${does} by itself, whatever led to it: up to ${perDay} a day, ${inAYear}`,
    ];
    expect(given('notes')).toEqual(one('Write notes in the folder Quail', 30));
    expect(given('reminders')).toEqual(one('Add reminders to the list Quail', 30));
    expect(given('events')).toEqual(one('Put events in the calendar Quail', 20));
    expect(given('drafts')).toEqual(one('Leave replies in Drafts', 20));
    expect(given('files')).toEqual(one('Write files in ~/Quail', 100));
    expect(given('tick', 'Groceries')).toEqual(one('Tick off reminders in the list "Groceries"', 30));
    expect(given('move-events', 'Home')).toEqual(one('Move events without guests in the calendar "Home"', 10));
    expect(given('put-away', 'news@shop.example')).toEqual(
      one('Archive mail from news@shop.example and mark it read', 20),
    );
    expect(given('label-mail', 'news@shop.example')).toEqual(
      one('Label mail from news@shop.example, or move it to a folder', 20),
    );
    expect(given('answer', ANA)).toEqual([
      "Send mail to ana@example.com by itself, when only your words or ana@example.com's led to it: up to 10 a day, until 27 March 2027. Quail can check that a mail comes from example.com, not which person there wrote it. It may say when you are free. Each one waits 10 minutes first, or 2 minutes once quail has done it well for a while, so you can stop it.",
    ]);
  });

  it('spells a place as the contract does', () => {
    const scopes = (name: string, place?: string) => {
      const grants = starter(name).grants(place, { now: NOW, own: OWN, address: 'me@example.com' });
      return 'problem' in grants ? [] : grants.map((g) => `${g.kind} ${g.scope}`);
    };
    expect(scopes('drafts')).toEqual(['mail.draft drafts:me@example.com']);
    expect(scopes('tick', 'A, B ')).toEqual(['reminder.done list:A, B ']);
    expect(scopes('answer', ' Ana@Example.COM ')).toEqual([`mail.send to:${ANA}`]);
    expect(scopes('put-away', ' News@Shop.Example ')).toEqual(['mail.file from:news@shop.example']);
    expect(scopes('label-mail', 'news@shop.example')).toEqual(['mail.label from:news@shop.example']);
  });

  it('is nowhere that a card could not offer it', () => {
    for (const { name, grants } of STARTERS) {
      const place = ['answer', 'put-away', 'label-mail'].includes(name) ? ANA : 'Home';
      const all = grants(place, { now: NOW, own: OWN, address: 'me@example.com' });
      if ('problem' in all) throw new Error(`${name}: ${all.problem}`);
      expect(all.length, name).toBeGreaterThan(0);
      expect(all.map((g) => [g.mission, g.mayTell, placeProblem(g, OWN)]).flat(2), name).toEqual(
        all.flatMap(() => [null, undefined]),
      );
    }
  });

  it('says what is missing when it can’t be given', () => {
    const o = { now: NOW, own: OWN };
    const noMail = { problem: 'Set up mail first: quail mail setup.' };
    expect(starter('drafts').grants(undefined, o)).toEqual(noMail);
    expect(starter('answer').grants(ANA, o)).toEqual(noMail);
    for (const name of ['put-away', 'label-mail']) expect(starter(name).grants(ANA, o)).toEqual(noMail);
    for (const place of [undefined, '', ' ']) {
      for (const name of ['put-away', 'label-mail'])
        expect(given(name, place)).toBe('Give one whole address, such as news@shop.example.');
      expect(given('tick', place)).toBe('Choose a list first.');
      expect(given('move-events', place)).toBe('Choose a calendar first.');
      expect(given('answer', place)).toBe('Give one whole address, such as ana@example.com.');
    }
  });

  // One scope is one set of people: a comma would add someone, and a letter that looks like another would be someone else.
  it.each([
    'ana',
    'ana@example',
    `${ANA},${BOB}`,
    `${ANA} ${BOB}`,
    'Ana <ana@example.com>',
    '<ana@example.com',
    'аna@example.com',
    'a@b@c.example',
    // What `src/mail/send.ts` sends no mail to: such a yes could never be used.
    'ana@example.1',
    'ana@-example.com',
    `${'a'.repeat(65)}@example.com`,
  ])('gives no yes for the address %j', (place) => {
    expect(given('answer', place)).toBe('Give one whole address, such as ana@example.com.');
    for (const name of ['put-away', 'label-mail'])
      expect(given(name, place)).toBe('Give one whole address, such as news@shop.example.');
  });
});
