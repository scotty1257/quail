import { describe, expect, it } from 'vitest';
import {
  type Call,
  type Decision,
  decide,
  lookupProblem,
  named,
  type Rule,
  type World,
  yours,
} from '../src/autonomy/decide';
import { type Grant, TELLABLE } from '../src/autonomy/grant';
import { KINDS, type Kind, specOf } from '../src/autonomy/kinds';
import {
  DATA_KINDS,
  join,
  joinTwo,
  kindsIn,
  type Label,
  MOST_WRITERS,
  OWNER_SAID,
  others,
  parseLabel,
  QUAIL_SAID,
  UNLABELLED,
  unseenBy,
  type Writer,
} from '../src/autonomy/label';
import { offerFor } from '../src/autonomy/offer';
import { missing, OUTCOMES, type SetUp } from '../src/autonomy/outcomes';
import { asksAbout, endsGrant, enough, RECORD } from '../src/autonomy/record';
import { GATED_IN_CHATS, keptBack } from '../src/llm/share';

const NOW = Date.UTC(2026, 11, 27, 12);
const DAY = 24 * 3_600_000;
const ANA = 'ana@example.com';
const BOB = 'bob@example.com';

/** Ana's own mail, which she has seen. */
const FROM_ANA: Label = { writers: [`mail:${ANA}`], holds: { mail: [ANA] } };
/** A mail the owner sent to Bob, which Ana has not seen. */
const OWN_TO_BOB: Label = { writers: ['owner'], holds: { mail: [BOB] } };
const PAGE: Label = { writers: ['site:evil.example'], holds: {} };
const MY_DAY: Label = { writers: ['owner'], holds: { calendar: [] } };
/** What a tool gets when it makes the writers from no rows. The type allows it, and it must not pass for clean. */
const NO_WRITERS: Label = { writers: [], holds: {} };

/** The owner lets quail answer Ana when her own words led to it. */
const ANSWERS_ANA: Grant = {
  id: 1,
  kind: 'mail.send',
  scope: `to:${ANA}`,
  from: [`mail:${ANA}`],
  mayTell: [],
  mission: null,
  perDay: 10,
  expires: NOW + DAY,
};
const REMINDS: Grant = { ...ANSWERS_ANA, id: 2, kind: 'reminder.add', scope: 'list:Quail', from: 'anyone' };

const world = (o: Partial<World> = {}): World => ({
  now: NOW,
  running: true,
  grants: [ANSWERS_ANA, REMINDS],
  used: () => 0,
  usedAll: 0,
  perDay: 40,
  stopped: () => false,
  trusted: () => false,
  holdMs: { trial: 600_000, trusted: 120_000 },
  ...o,
});

/** A mail to Ana. What it carries has the session's own label unless a case says otherwise. */
const call = (o: Partial<Call> = {}): Call => {
  const control = o.control ?? FROM_ANA;
  return {
    kind: 'mail.send',
    scope: `to:${ANA}`,
    recipients: [ANA],
    mission: null,
    content: control,
    ...o,
    control,
  };
};

/** The rule that made it ask, else what it does. */
const comesTo = (d: Decision): Rule | 'run' | 'hold' => (d.do === 'ask' ? d.rule : d.do);
const outcome = (c: Call, w: World = world()) => comesTo(decide(c, w));
/** What a call comes to when this is the only grant there is. */
const under = (g: Partial<Grant>, c: Call, w: Partial<World> = {}) =>
  outcome(c, world({ grants: [{ ...ANSWERS_ANA, ...g }], ...w }));

describe('decide: sending', () => {
  it('holds an answer to Ana from her own mail, for longer while the grant is on trial', () => {
    expect(decide(call(), world())).toEqual({ do: 'hold', grant: 1, ms: 600_000 });
    expect(decide(call(), world({ trusted: (id) => id === 1 }))).toEqual({ do: 'hold', grant: 1, ms: 120_000 });
  });

  it('asks before what it does not know, or what it always asks about, whatever a grant says', () => {
    expect(outcome(call({ kind: 'mail.burn' }))).toBe('unknown-kind');
    expect(outcome(call({ kind: 'toString' }))).toBe('unknown-kind');
    expect(under({ kind: 'command.run', perDay: 9 }, call({ kind: 'command.run' }))).toBe('always-asks');
  });

  it('asks while it is paused, with everything else in order', () => {
    expect(outcome(call(), world({ running: false }))).toBe('paused');
  });

  it('asks without a live grant for exactly this kind, this place and this mission', () => {
    expect(outcome(call(), world({ grants: [] }))).toBe('no-grant');
    expect(outcome(call(), world({ grants: [], stopped: () => true, usedAll: 40 }))).toBe('no-grant'); // named first
    expect(outcome(call({ scope: 'to:eve@evil.example', recipients: ['eve@evil.example'] }))).toBe('no-grant');
    expect(under({ kind: 'message.send' }, call())).toBe('no-grant');
    expect(under({ expires: NOW }, call())).toBe('no-grant');
    expect(under({ expires: NOW + 1 }, call())).toBe('hold');
    expect(under({ mission: 'm1' }, call())).toBe('no-grant');
    expect(under({ mission: 'm1' }, call({ mission: 'm2' }))).toBe('no-grant');
    expect(under({ mission: 'm1' }, call({ mission: 'm1' }))).toBe('hold');
    expect(under({ mission: null }, call({ mission: 'm1' }))).toBe('hold');
  });

  it("asks when anybody the grant doesn't name wrote some of it: a page's words can't ride on Ana's grant", () => {
    expect(outcome(call({ control: join(FROM_ANA, PAGE) }))).toBe('writers');
    expect(outcome(call({ control: OWNER_SAID, content: PAGE }))).toBe('writers'); // a page's draft, a clean session
    expect(outcome(call({ control: PAGE, content: OWNER_SAID }))).toBe('writers');
    expect(outcome(call({ control: UNLABELLED }))).toBe('writers');
    // Somebody at her company who writes her address in From: only the domain is proven.
    expect(outcome(call({ control: { ...FROM_ANA, writers: ['domain:example.com'] } }))).toBe('writers');
    expect(under({ from: [] }, call())).toBe('writers');
    expect(under({ from: 'anyone' }, call({ control: PAGE }))).toBe('writers'); // 'anyone' counts for nothing here
  });

  it('takes a label that names no writers for the words of somebody unknown', () => {
    expect(outcome(call({ control: NO_WRITERS, content: OWNER_SAID }))).toBe('writers');
    expect(outcome(call({ control: OWNER_SAID, content: NO_WRITERS }))).toBe('writers');
    expect(outcome(call({ control: join(OWNER_SAID, NO_WRITERS) }))).toBe('writers');
  });

  it('asks when nobody is named who would get it, whatever was allowed: what they have not seen is not known', () => {
    const chat = { kind: 'message.send', scope: 'chat:42' };
    const allowed: Partial<Grant> = { ...chat, from: [] };
    const nobody = call({ ...chat, recipients: [], control: { writers: ['owner'], holds: { messages: [] } } });
    expect(under(allowed, nobody)).toBe('tells');
    expect(under(allowed, call({ ...chat, recipients: [], control: OWNER_SAID }))).toBe('tells');
    expect(under(allowed, call({ ...chat, recipients: ['+15550100'], control: OWNER_SAID }))).toBe('hold');
    expect(outcome(nobody, world({ grants: [] }))).toBe('tells'); // its card says so too
  });

  it('asks when it could tell Ana something she has not seen, but for the calendar when the grant says so', () => {
    expect(outcome(call({ content: OWN_TO_BOB }))).toBe('tells');
    expect(outcome(call({ control: join(FROM_ANA, OWN_TO_BOB) }))).toBe('tells');
    expect(outcome(call({ control: join(FROM_ANA, MY_DAY) }))).toBe('tells');
    expect(under({ mayTell: ['calendar'] }, call({ control: join(FROM_ANA, MY_DAY) }))).toBe('hold');
    expect(under({ mayTell: ['calendar'] }, call({ control: MY_DAY }))).toBe('hold');
    // A row somebody made by hand that names more than TELLABLE counts for nothing.
    expect(under({ mayTell: [...DATA_KINDS] }, call({ control: join(FROM_ANA, OWN_TO_BOB) }))).toBe('tells');
    // Everyone it goes to has to have seen it, not one of them.
    const both = { scope: `to:${ANA},${BOB}`, recipients: [ANA, BOB] };
    expect(under({ scope: both.scope }, call(both))).toBe('tells');
  });

  it("asks after the owner stopped one like it, and past the grant's and the day's limit", () => {
    expect(outcome(call(), world({ stopped: (kind, scope) => kind === 'mail.send' && scope === `to:${ANA}` }))).toBe(
      'stopped',
    );
    expect(under({ perDay: 2 }, call(), { used: () => 1 })).toBe('hold');
    expect(under({ perDay: 2 }, call(), { used: () => 2 })).toBe('limit');
    expect(under({ perDay: 0 }, call())).toBe('limit');
    expect(under({ perDay: 999 }, call(), { used: () => 10 })).toBe('limit'); // never more than the kind allows
    expect(outcome(call(), world({ usedAll: 39 }))).toBe('hold');
    expect(outcome(call(), world({ usedAll: 40 }))).toBe('day-limit');
  });

  it('asks when a count or a limit is missing or is no number', () => {
    const none = undefined as unknown as number;
    for (const n of [Number.NaN, none]) {
      expect(outcome(call(), world({ usedAll: n })), 'done today').toBe('day-limit');
      expect(outcome(call(), world({ perDay: n })), 'the limit of the day').toBe('day-limit');
      expect(outcome(call(), world({ used: () => n })), 'done under the grant').toBe('limit');
      expect(under({ perDay: n }, call()), 'the limit of the grant').toBe('limit');
      expect(under({ expires: n }, call()), 'the end of the grant').toBe('no-grant');
      expect(outcome(call(), world({ now: n })), 'the time').toBe('no-grant');
    }
  });

  it('looks at each grant that is live, with its own count, and gives the first reason when none fits', () => {
    const forMission: Grant = { ...ANSWERS_ANA, id: 7, from: [], mission: 'm1' };
    const inMission = call({ mission: 'm1' });
    const both = [forMission, ANSWERS_ANA];
    expect(decide(inMission, world({ grants: both }))).toMatchObject({ do: 'hold', grant: 1 });
    expect(outcome(inMission, world({ grants: both, used: (id) => (id === 1 ? 10 : 0) }))).toBe('writers');
    expect(outcome(inMission, world({ grants: both, used: (id) => (id === 7 ? 10 : 0) }))).toBe('hold');
  });

  it('tells the owner why, in a sentence that names who and what', () => {
    const why = (c: Call, w: World = world()) => {
      const d = decide(c, w);
      return d.do === 'ask' ? d.why : d.do;
    };
    expect(why(call({ kind: 'mail.burn' }))).toBe('Quail does not know this kind of action.');
    expect(why(call({ kind: 'command.run' }))).toBe('Quail always asks before this.');
    expect(why(call({ recipients: [] }))).toBe("Quail can't tell who would get this.");
    expect(why(call(), world({ running: false }))).toBe('The assistant is paused.');
    expect(why(call(), world({ grants: [] }))).toBe('You have not said quail may do this by itself.');
    expect(why(call(), world({ stopped: () => true }))).toBe('You stopped one like it in the last day.');
    expect(why(call(), world({ used: () => 10 }))).toBe("Today's limit for this is used up.");
    expect(why(call(), world({ usedAll: 40 }))).toBe("Today's limit for everything quail does by itself is used up.");
    expect(why(call({ control: PAGE }))).toBe('It read words from a web page (evil.example).');
    expect(why(call({ content: OWN_TO_BOB }))).toBe('It may hold your mail, which ana@example.com has not seen.');
  });

  it('gives every writer and every kind of data words of their own', () => {
    const writers: Writer[] = [
      `mail:${ANA}`,
      'domain:example.com',
      'message:+15550100',
      'event:boss@example.com',
      'site:a.example',
      'app:com.apple.Safari',
      'mcp:files',
      'memory',
      'unknown',
    ];
    expect(writers.map(named)).toEqual([
      ANA,
      'someone at example.com',
      '+15550100',
      'boss@example.com',
      'a web page (a.example)',
      'an app on your screen (com.apple.Safari)',
      'the MCP server files',
      'something quail remembered',
      'someone quail could not identify',
    ]);
    expect(new Set(DATA_KINDS.map(yours)).size).toBe(DATA_KINDS.length);
  });
});

describe('decide: what can be undone here', () => {
  const add = (control: Label) => call({ kind: 'reminder.add', scope: 'list:Quail', recipients: [], control });

  it('happens at once, and takes words from anyone when the owner said so', () => {
    expect(decide(add(UNLABELLED), world())).toEqual({ do: 'run', grant: 2 });
    expect(decide(add(PAGE), world({ trusted: () => true }))).toEqual({ do: 'run', grant: 2 });
  });

  it('asks when the grant names writers and somebody else wrote some of it', () => {
    expect(under({ ...REMINDS, from: [] }, add(UNLABELLED))).toBe('writers');
    expect(under({ ...REMINDS, from: [] }, add(NO_WRITERS))).toBe('writers');
    expect(under({ ...REMINDS, from: [`mail:${ANA}`] }, add(FROM_ANA))).toBe('run');
  });
});

/**
 * Every kind with its place and the people who will see it, spelled as the contract has them, and what it comes to under
 * a grant for exactly that. Typed by Kind, so a new kind doesn't compile without a row.
 */
const PLACES: Record<Kind, { scope: string; recipients?: string[]; covered: 'run' | 'hold' | 'always-asks' }> = {
  'todo.add': { scope: 'todos', covered: 'run' },
  'todo.done': { scope: 'todos', covered: 'run' },
  'note.add': { scope: 'folder:Quail', covered: 'run' },
  'reminder.add': { scope: 'list:Quail', covered: 'run' },
  'reminder.done': { scope: 'list:Home', covered: 'run' },
  'event.add': { scope: 'calendar:Quail', covered: 'run' },
  'event.move': { scope: 'calendar:Work', covered: 'run' },
  'mail.draft': { scope: 'drafts:me@example.com', covered: 'run' },
  'mail.file': { scope: `from:${ANA}`, covered: 'run' },
  'mail.label': { scope: 'mailbox:me@example.com', covered: 'run' },
  'file.write': { scope: 'folder:/Users/me/Quail', covered: 'run' },
  'file.move': { scope: 'folder:/Users/me/Downloads', covered: 'run' },
  'mail.send': { scope: `to:${ANA}`, recipients: [ANA], covered: 'hold' },
  'message.send': { scope: 'to:+15550100', recipients: ['+15550100'], covered: 'hold' },
  'mail.sendFiles': { scope: `to:${ANA}`, recipients: [ANA], covered: 'always-asks' },
  'event.invite': { scope: `to:${ANA},${BOB}`, recipients: [ANA, BOB], covered: 'always-asks' },
  'command.run': { scope: 'folder:/Users/me/code', covered: 'always-asks' },
  'memory.save': { scope: 'memory', covered: 'always-asks' },
  'mission.start': { scope: 'missions', covered: 'always-asks' },
  'skill.run': { scope: 'skill:timesheet#0123456789ab', covered: 'hold' },
  'skill.finish': { scope: 'skill:timesheet#0123456789ab', covered: 'always-asks' },
};

describe.each(Object.entries(PLACES) as [Kind, (typeof PLACES)[Kind]][])('%s', (kind, { covered, ...where }) => {
  const c = call({ kind, scope: where.scope, recipients: where.recipients ?? [], control: OWNER_SAID });
  const most = KINDS[kind].perDay;
  const g: Grant = { ...ANSWERS_ANA, kind, scope: where.scope, from: [], perDay: 999 };
  const orAsks = (rule: Rule) => (covered === 'always-asks' ? covered : rule);

  it(`comes to ${covered} under a grant for exactly this place, up to the kind's own limit a day`, () => {
    expect(outcome(c, world({ grants: [g], used: () => Math.max(most - 1, 0) }))).toBe(covered);
    expect(outcome(c, world({ grants: [g], used: () => most }))).toBe(orAsks('limit'));
  });

  it('asks without one, at any other place, for people it does not name, and while paused', () => {
    expect(outcome(c, world({ grants: [] }))).toBe(orAsks('no-grant'));
    expect(outcome({ ...c, scope: `${where.scope}/x` }, world({ grants: [g] }))).toBe(orAsks('no-grant'));
    expect(outcome(c, world({ grants: [{ ...g, scope: '*' }] }))).toBe(orAsks('no-grant')); // there is no wildcard
    expect(outcome(c, world({ grants: [g], running: false }))).toBe(orAsks('paused'));
    if (where.recipients) expect(outcome({ ...c, recipients: [] }, world({ grants: [g] }))).toBe(orAsks('tells'));
  });

  it('is offered a grant that covers it, or none when it always asks', () => {
    const offer = offerFor(c, NOW);
    expect(offer && outcome(c, world({ grants: [{ id: 9, ...offer }] }))).toBe(
      covered === 'always-asks' ? undefined : covered,
    );
  });
});

describe('kinds', () => {
  it('knows only its own names, not what every object has', () => {
    expect(specOf('mail.send')).toBe(KINDS['mail.send']);
    for (const name of ['', 'mail', 'toString', '__proto__', 'constructor']) expect(specOf(name), name).toBeUndefined();
  });

  it('puts away or labels at most 20 mails a day for one sender', () => {
    expect([KINDS['mail.file'].perDay, KINDS['mail.label'].perDay]).toEqual([20, 20]);
  });

  it('allows nothing a day by itself of what it always asks about', () => {
    const asking = Object.values(KINDS).filter((k) => k.tier === 'ask');
    expect(asking.map((k) => k.perDay)).toEqual(asking.map(() => 0));
  });
});

/** Numbers from 0 to 1 that are the same in every run (mulberry32). */
function randomFrom(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

describe('decide, in 200,000 random cases', () => {
  const random = randomFrom(20261227);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
  const some = <T>(list: readonly T[], chance: number): T[] => list.filter(() => random() < chance);

  const WRITERS: Writer[] = [
    'owner',
    'quail',
    `mail:${ANA}`,
    `mail:${BOB}`,
    'site:a.example',
    'memory',
    'unknown',
    'event:x@y.example',
  ];
  const HELD = ['calendar', 'mail', 'files', 'other'] as const;
  const randomLabel = (): Label => {
    const writers = some(WRITERS, 0.2);
    const holds = Object.fromEntries(some(HELD, 0.25).map((k) => [k, some([ANA, BOB], 0.7)]));
    return { writers: writers.length || random() < 0.2 ? writers : ['owner'], holds };
  };
  const randomGrant = (kind: string, id: number): Grant => ({
    ...ANSWERS_ANA,
    id,
    kind,
    from: random() < 0.3 ? 'anyone' : some(WRITERS, 0.7),
    mayTell: some(HELD, 0.6),
    mission: pick([null, null, 'm1']),
    perDay: pick([0, 9, 9, 9]),
    expires: NOW + pick([1, 1, 1, -1]),
  });

  /** Written again by hand, not with decide()'s own helpers: who wrote it, and who has seen what it carries. */
  const strangersIn = (c: Call, g: Grant): Writer[] => {
    const allowed: readonly Writer[] = g.from === 'anyone' ? [] : g.from;
    return [c.control, c.content]
      .flatMap((l): readonly Writer[] => (l.writers.length ? l.writers : ['unknown']))
      .filter((w) => w !== 'owner' && w !== 'quail' && !allowed.includes(w));
  };
  const wouldTell = (c: Call, g: Grant): boolean =>
    Object.entries(c.content.holds).some(
      ([kind, seen]) =>
        c.recipients.some((who) => !seen.includes(who)) && !(kind === 'calendar' && g.mayTell.includes('calendar')),
    );

  /** What one random case shows: whether it acts, whether one more text made it ask, and what went wrong. */
  function oneCase(): { acts: boolean; turned: boolean; wrong?: string } {
    const kind = pick(Object.keys(KINDS) as Kind[]);
    const recipients = KINDS[kind].tier === 'undo' || random() < 0.2 ? [] : [ANA];
    const c = call({ kind, recipients, control: randomLabel(), content: randomLabel(), mission: pick([null, 'm1']) });
    const grants = [randomGrant(kind, 1), ...(random() < 0.3 ? [randomGrant(kind, 2)] : [])];
    const w = world({ grants, running: random() < 0.95, used: () => 1 });
    const was = decide(c, w);
    const text = randomLabel();
    const more = decide({ ...c, control: join(c.control, text), content: join(c.content, text) }, w);
    const fewer = decide(c, { ...w, grants: grants.slice(1) });
    const wrong = () => {
      if (was.do === 'ask' && more.do !== 'ask') return 'one more text turned an ask into an act';
      if (was.do === 'ask' && fewer.do !== 'ask') return 'a grant less turned an ask into an act';
      if (decide(c, { ...w, running: false }).do !== 'ask') return 'it acted while paused';
      if (decide(c, { ...w, grants: [] }).do !== 'ask') return 'it acted without a grant';
      if (was.do === 'ask') return undefined;
      const g = grants.find((x) => x.id === was.grant)!;
      if (KINDS[kind].tier !== (was.do === 'run' ? 'undo' : 'hold')) return `it did "${was.do}" with ${kind}`;
      if (was.do === 'hold' && strangersIn(c, g).length) return 'it sent the words of somebody the grant leaves out';
      if (was.do === 'hold' && wouldTell(c, g)) return 'it told Ana what she had not seen';
      if (was.do === 'hold' && !recipients.length && kind !== 'skill.run')
        return `it did ${kind} for nobody it could name`;
      return undefined;
    };
    return { acts: was.do !== 'ask', turned: was.do !== 'ask' && more.do === 'ask', wrong: wrong() };
  }

  it('never lets more text, fewer grants or a pause turn an ask into an act, nor tells anyone something new', () => {
    const wrong: string[] = [];
    let [acts, turned] = [0, 0];
    for (let i = 0; i < 200_000; i++) {
      const seen = oneCase();
      if (seen.wrong) wrong.push(`case ${i}: ${seen.wrong}`);
      acts += Number(seen.acts);
      turned += Number(seen.turned);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    // The cases mean something only when plenty of them act, and plenty of those are stopped by one more text.
    expect(acts).toBeGreaterThan(10_000);
    expect(turned).toBeGreaterThan(2_000);
  }, 60_000);
});

describe('labels', () => {
  it('reads back what it wrote', () => {
    const fromCompany: Label = { writers: ['domain:example.com'], holds: { mail: [ANA] } };
    for (const l of [FROM_ANA, MY_DAY, OWNER_SAID, QUAIL_SAID, UNLABELLED, fromCompany])
      expect(parseLabel(JSON.stringify(l))).toEqual(l);
  });

  it.each([
    [undefined],
    [null],
    [''],
    ['null'],
    ['{}'],
    ['[]'],
    ['{"writers":[],"holds":{}}'],
    ['{"writers":"owner","holds":{}}'],
    ['{"writers":["owner"]}'],
    ['{"writers":["owner"],"holds":[]}'],
    ['{"writers":["owner"],"holds":""}'],
    ['{"writers":["owner"],"holds":null}'],
    ['{"writers":["root"],"holds":{}}'],
    ['{"writers":["mail:"],"holds":{}}'],
    ['{"writers":["owner",7],"holds":{}}'],
    ['{"writers":[["owner"]],"holds":{}}'],
    ['{"writers":["owner"],"holds":{"x":[]}}'],
    ['{"writers":["owner"],"holds":{"__proto__":[]}}'],
    ['{"writers":["owner"],"holds":{}'],
  ])('reads %s as unlabelled, never as clean, so nothing is sent on it', (text) => {
    expect(parseLabel(text)).toEqual(UNLABELLED);
    expect(outcome(call({ control: parseLabel(text) }))).toBe('writers');
  });

  it.each<[string, Label['holds']]>([
    ['{"writers":[],"holds":{"mail":["ana@example.com"]}}', { mail: [ANA], other: [] }],
    ['{"writers":["root"],"holds":{"mail":["ana@example.com"]}}', { mail: [], other: [] }],
    ['{"holds":{"mail":[],"calendar":[]}}', { calendar: [], mail: [], other: [] }],
    ['{"writers":["owner"],"holds":{"mail":["ana@example.com"],"x":[]}}', { mail: [], other: [] }],
    ['{"writers":["owner"],"holds":{"mail":["Ana@X"]}}', { mail: [], other: [] }],
    ['{"writers":["owner"],"holds":{"mail":[7]}}', { mail: [], other: [] }],
    ['{"writers":["owner"],"holds":{"mail":null}}', { mail: [], other: [] }],
  ])('reads %s as the words of somebody unknown, and keeps the private kinds it names', (text, holds) => {
    expect(parseLabel(text)).toEqual({ writers: ['unknown'], holds });
    expect(outcome(call({ control: parseLabel(text) }))).toBe('writers');
  });

  it.each<[string, Label]>([
    ['names no writers', { writers: [], holds: { mail: [ANA] } }],
    ['names an MCP server with a space in its name', join(FROM_ANA, { writers: ['mcp:my files'], holds: {} })],
    ['names a writer that is too long', join(FROM_ANA, { writers: [`site:${'a'.repeat(321)}`], holds: {} })],
    ['names a reader in capitals', { writers: ['owner'], holds: { mail: ['Ana@example.com'] } }],
  ])('holds a chat to the same after a save as before when it %s', (_, l) => {
    const heldBack = (x: Label) => keptBack(false, { holds: kindsIn(x), background: false, shared: ['memory'] });
    const saved = parseLabel(JSON.stringify(l));
    expect([l, saved, join(OWNER_SAID, saved)].map(heldBack)).toEqual([['mail'], ['mail'], ['mail']]);
  });

  it('gets only stricter when texts are put together: every writer, every kind, only readers who saw all of a kind', () => {
    expect(join(OWN_TO_BOB, FROM_ANA, MY_DAY)).toEqual({
      writers: [`mail:${ANA}`, 'owner'],
      holds: { calendar: [], mail: [] },
    });
    // The owner's calendar beside it changes nothing about who has seen the mail.
    expect(joinTwo(FROM_ANA, MY_DAY).holds).toEqual({ calendar: [], mail: [ANA] });
    expect(join(FROM_ANA)).toEqual(FROM_ANA);
  });

  it('reads one that names no writers as unlabelled, alone and beside any other, and keeps what it holds', () => {
    expect(join(NO_WRITERS)).toEqual(UNLABELLED);
    const beside = { writers: ['owner', 'unknown'], holds: { other: [] } };
    expect(join(OWNER_SAID, NO_WRITERS)).toEqual(beside);
    expect(join(NO_WRITERS, OWNER_SAID)).toEqual(beside);
    expect(joinTwo(NO_WRITERS, OWNER_SAID)).toEqual(beside);
    expect(join({ writers: [], holds: { mail: [ANA] } })).toEqual({
      writers: ['unknown'],
      holds: { mail: [ANA], other: [] },
    });
    expect(others(NO_WRITERS)).toEqual(['unknown']);
    expect(kindsIn(NO_WRITERS)).toEqual(['other']);
    expect(unseenBy({ writers: [], holds: { other: [ANA] } }, [ANA])).toEqual(['other']);
  });

  it('keeps more writers than it can name as unknown', () => {
    const pages = (n: number) =>
      Array.from({ length: n }, (_, i): Label => ({ writers: [`site:${i}.example`], holds: { files: [] } }));
    expect(join(OWNER_SAID, ...pages(MOST_WRITERS - 1)).writers).toHaveLength(MOST_WRITERS);
    expect(join(OWNER_SAID, ...pages(MOST_WRITERS))).toEqual({ writers: ['unknown'], holds: { files: [] } });
  });

  it('knows who has not seen all of it, whatever the case of their address', () => {
    expect(unseenBy(FROM_ANA, ['ANA@example.com'])).toEqual([]);
    expect(unseenBy(FROM_ANA, [ANA, BOB])).toEqual(['mail']);
    expect(unseenBy(join(FROM_ANA, OWN_TO_BOB), [ANA])).toEqual(['mail']);
    expect(unseenBy(MY_DAY, [])).toEqual([]);
    expect(kindsIn(join(OWN_TO_BOB, MY_DAY))).toEqual(['calendar', 'mail']);
    expect(others(join(OWNER_SAID, QUAIL_SAID, PAGE))).toEqual(['site:evil.example']);
  });
});

describe('offerFor', () => {
  it('offers the narrowest grant that covers the call it was made from', () => {
    expect(offerFor(call(), NOW)).toEqual({
      kind: 'mail.send',
      scope: `to:${ANA}`,
      from: [`mail:${ANA}`],
      mayTell: [],
      mission: null,
      perDay: 10,
      expires: NOW + 90 * DAY,
    });
    expect(offerFor(call({ control: MY_DAY }), NOW)?.mayTell).toEqual(['calendar']);
    expect(offerFor(call({ control: OWNER_SAID, content: FROM_ANA }), NOW)?.from).toEqual([`mail:${ANA}`]);
  });

  it('offers words from anyone, for a year, only for what can be undone', () => {
    const reminder = call({ kind: 'reminder.add', scope: 'list:Quail', recipients: [], control: PAGE });
    expect(offerFor(reminder, NOW)).toMatchObject({ from: 'anyone', mayTell: [], expires: NOW + 365 * DAY });
  });

  it('never ties an offer to the mission the call came from', () => {
    expect(offerFor(call({ mission: 'm1' }), NOW)?.mission).toBeNull();
  });

  it.each<[string, Partial<Call>]>([
    ['a page wrote some of it', { control: join(FROM_ANA, PAGE) }],
    ['a page wrote what it carries', { content: PAGE }],
    ['a page was read on the way', { control: PAGE, content: FROM_ANA }],
    ['nobody knows who wrote it', { control: UNLABELLED }],
    ['no writer is named', { control: NO_WRITERS, content: OWNER_SAID }],
    ['no writer of what it carries is named', { control: OWNER_SAID, content: NO_WRITERS }],
    ['nobody is named who would get it', { control: OWNER_SAID, recipients: [] }],
    ['only the domain is proven', { control: { ...FROM_ANA, writers: ['domain:example.com'] } }],
    ['an event names the writer', { control: { ...FROM_ANA, writers: ['event:a@b.example'] } }],
    ['it could tell her about other mail', { control: join(FROM_ANA, OWN_TO_BOB) }],
    ['the kind always asks', { kind: 'command.run' }],
    ['nobody knows the kind', { kind: 'mail.burn' }],
  ])('offers nothing when %s', (_, o) => {
    expect(offerFor(call(o), NOW)).toBeUndefined();
  });
});

describe('lookupProblem', () => {
  it('leaves a session alone that has read nothing private', () => {
    expect(lookupProblem(PAGE, 'x'.repeat(900), [])).toBeUndefined();
  });

  it('lets one that read a shared calendar look something short up', () => {
    expect(lookupProblem(MY_DAY, 'x'.repeat(200), ['calendar'])).toBeUndefined();
    expect(lookupProblem(MY_DAY, 'x'.repeat(201), ['calendar'])).toBe(
      'its words are too long for a session that has read your calendar',
    );
    expect(lookupProblem(MY_DAY, 'opening hours', [])).toBe(
      'it uses the network, and this session has read your calendar',
    );
  });

  it('keeps one that read anything else off the network, whatever is shared', () => {
    for (const kind of DATA_KINDS.filter((k) => !TELLABLE.includes(k)))
      expect(lookupProblem({ writers: ['owner'], holds: { [kind]: [ANA] } }, 'x', DATA_KINDS), kind).toBe(
        `it uses the network, and this session has read ${yours(kind)}`,
      );
    expect(lookupProblem(join(MY_DAY, FROM_ANA), 'x', DATA_KINDS)).toMatch(/your mail/);
  });

  it('keeps one off the network when nobody can say who wrote what it read', () => {
    const why = 'it uses the network, and this session has read something quail could not sort';
    expect(lookupProblem(UNLABELLED, 'x', DATA_KINDS)).toBe(why);
    expect(lookupProblem(NO_WRITERS, 'x', DATA_KINDS)).toBe(why);
  });
});

describe('the track record', () => {
  it('is enough only with both the times and the days', () => {
    expect(enough({ times: 5, days: 3 }, RECORD.trusted)).toBe(true);
    expect(enough({ times: 4, days: 3 }, RECORD.trusted)).toBe(false);
    expect(enough({ times: 50, days: 2 }, RECORD.trusted)).toBe(false);
  });

  it('ends a grant after one that was wrong, or two in a row nobody can tell about, and says so', () => {
    expect(endsGrant({ wrong: true, unknownInARow: 0 })).toBe('You said one was wrong.');
    expect(endsGrant({ wrong: false, unknownInARow: 2 })).toBe(
      'Quail could not tell twice in a row whether it was done.',
    );
    expect(endsGrant({ wrong: false, unknownInARow: 1 })).toBeUndefined();
  });

  it('asks about a grant when 3 of the last 10 runs were taken back, and not about older ones', () => {
    expect(asksAbout({ runs: 10, back: 3 })).toBe(true);
    expect(asksAbout({ runs: 3, back: 3 })).toBe(true);
    expect(asksAbout({ runs: 10, back: 2 })).toBe(false);
    expect(asksAbout({ runs: 11, back: 3 })).toBe(false);
  });
});

describe('what setup says is missing', () => {
  const mail = OUTCOMES.find((o) => o.name === 'mail')!;
  const hosted = { name: 'anthropic/claude-sonnet-5', hosted: true };
  const works: SetUp = { model: hosted, shared: ['calendar', 'mail'], on: ['mail'], broken: {} };

  it('is nothing when it is switched on, can be read and may be sent', () => {
    expect(missing(mail, works)).toBeUndefined();
    expect(missing(mail, { ...works, broken: { calendar: 'not asked about here' } })).toBeUndefined();
  });

  it('is the source that is off, then what is wrong with it, then the switch for sharing', () => {
    expect(missing(mail, { ...works, on: ['calendar'] })).toBe('Quail may not look at your mail yet.');
    expect(missing(mail, { ...works, broken: { mail: 'Sign in to your mail again.' } })).toBe(
      'Sign in to your mail again.',
    );
    expect(missing(mail, { ...works, shared: ['calendar'] })).toBe(
      'Your mail may not go to anthropic/claude-sonnet-5. Allow it, or choose a model on this Mac.',
    );
  });

  it('asks for no sharing when the model is on this Mac', () => {
    expect(missing(mail, { ...works, shared: [], model: { name: 'ornith', hosted: false } })).toBeUndefined();
  });
});

describe('keptBack: what a model may not get', () => {
  it('holds a chat to what the new sources bring, and a background session to everything', () => {
    const holds = ['mail', 'files', 'memory', 'other'] as const;
    expect(keptBack(false, { holds, background: false, shared: ['memory'] })).toEqual(['mail']);
    expect(keptBack(false, { holds, background: true, shared: ['memory'] })).toEqual(['mail', 'files', 'other']);
    expect(keptBack(false, { holds, background: true, shared: ['memory', 'mail', 'files'] })).toEqual(['other']);
  });

  it('gives a model on this Mac all of it', () => {
    expect(keptBack(true, { holds: DATA_KINDS, background: true, shared: [] })).toEqual([]);
  });

  it('leaves files and memories in a chat as they are today', () => {
    expect(DATA_KINDS.filter((k) => !GATED_IN_CHATS.includes(k))).toEqual(['files', 'memory', 'other']);
  });
});
