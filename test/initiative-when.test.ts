import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Writer } from '../src/autonomy/label';
import { NUMBERS } from '../src/autonomy/numbers';
import { MODEL_KINDS, NUDGE_KINDS, type NudgeKind } from '../src/initiative/kinds';
import {
  type Facts,
  type Reason,
  type Row,
  reasonOf,
  type Said,
  type Tone,
  toneFor,
  weigh,
} from '../src/initiative/weigh';
import {
  CHANNELS,
  type Channel,
  channelFor,
  doseOf,
  type Fades,
  gladOf,
  type Loss,
  type Moment,
  quieter,
  type Weighed,
  type Welcome,
  worthOf,
} from '../src/initiative/when';
import type { Sender } from '../src/initiative/whose';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 11, 28, 10);

const WELCOMES: readonly Welcome[] = ['unlikely', 'maybe', 'likely', 'sure'];
const LOSSES: readonly Loss[] = ['nothing', 'small', 'real', 'serious'];
const FADES: readonly Fades[] = ['minutes', 'hours', 'days'];

const rank = (c: Channel) => CHANNELS.indexOf(c);
const moment = (o: Partial<Moment> = {}): Moment => ({
  now: NOW,
  digestAt: NOW + 8 * HOUR,
  told: [],
  perDay: NUMBERS.nudges.day,
  ...o,
});
const weighed = (o: Partial<Weighed> = {}): Weighed => ({
  glad: gladOf('sure', 0),
  loss: 'real',
  fades: 'hours',
  at: NOW,
  most: 'now',
  least: 'silent',
  pressing: false,
  ...o,
});

/** Numbers between 0 and 1, the same in every run, so a case that fails can be found again. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1_103_515_245 + 12_345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

describe('the kinds', () => {
  it('lets a model use only its five, and never "leave", which passes the night and the limit', () => {
    expect(MODEL_KINDS).toEqual(['reply', 'date', 'money', 'want', 'news']);
    for (const kind of MODEL_KINDS) expect(NUDGE_KINDS).toHaveProperty(kind);
  });
});

describe('gladOf', () => {
  it('pulls down what a model says, most of all "sure"', () => {
    expect(WELCOMES.map((said) => gladOf(said, 0).toFixed(2))).toEqual(['0.16', '0.30', '0.48', '0.68']);
  });

  it('knows that some kinds are welcome more often than others', () => {
    expect(gladOf('sure', NUDGE_KINDS.want.start)).toBeGreaterThan(gladOf('sure', NUDGE_KINDS.reply.start));
    expect(gladOf('sure', NUDGE_KINDS.news.start)).toBeLessThan(gladOf('sure', NUDGE_KINDS.reply.start));
  });
});

describe('doseOf', () => {
  it('counts an interruption half as much three hours later', () => {
    expect(doseOf([], NOW)).toBe(0);
    expect(doseOf([NOW], NOW)).toBeCloseTo(0.35);
    expect(doseOf([NOW, NOW - 3 * HOUR], NOW)).toBeCloseTo(0.525);
  });

  it('takes one that a clock set back put in the future for one of just now', () => {
    expect(doseOf([NOW + 24 * HOUR], NOW)).toBeCloseTo(0.35);
  });
});

describe('channelFor', () => {
  /** The table of spec-initiative 4.2: what the starting numbers do at 10:00, with the next summary at 18:00. */
  const leaving = weighed({
    glad: gladOf('sure', NUDGE_KINDS.leave.start),
    loss: 'serious',
    fades: 'minutes',
    by: NOW + 10 * MINUTE,
    least: 'now',
    pressing: true,
  });
  const likely = gladOf('likely', 0);
  it.each<[says: string, w: Weighed, m: Moment, table: string]>([
    ['leave in 10 minutes', leaving, moment(), '0.84 | -0.03 | -0.46 | 5.97 | now'],
    [
      'a meeting today moved',
      weighed({ glad: gladOf('sure', NUDGE_KINDS.moved.start) }),
      moment(),
      '0.82 | 0.58 | 1.80 | 1.66 | break',
    ],
    ['someone asks, loses use in hours, sure', weighed(), moment(), '0.68 | 0.44 | 1.26 | 1.01 | break'],
    ['the same, likely', weighed({ glad: likely }), moment(), '0.48 | 0.25 | 0.51 | 0.09 | break'],
    [
      'the same, with the summary in one hour',
      weighed({ glad: likely }),
      moment({ digestAt: NOW + HOUR }),
      '0.48 | 1.10 | 0.51 | 0.09 | digest',
    ],
    ['the same, no hurry', weighed({ glad: likely, fades: 'days' }), moment(), '0.48 | 1.22 | 0.60 | 0.09 | digest'],
    [
      'an overlap next week',
      weighed({ glad: gladOf('likely', NUDGE_KINDS.clash.start), fades: 'days' }),
      moment(),
      '0.63 | 1.67 | 1.20 | 0.79 | digest',
    ],
    [
      'serious, hours, likely',
      weighed({ glad: likely, loss: 'serious' }),
      moment(),
      '0.48 | 0.85 | 2.72 | 2.47 | break',
    ],
    [
      'serious, minutes, from a stranger',
      weighed({ loss: 'serious', fades: 'minutes', most: 'digest' }),
      moment(),
      '0.68 | -0.06 | 1.65 | 4.39 | digest',
    ],
    [
      'an offer',
      weighed({ glad: gladOf('unlikely', 0), loss: 'small', fades: 'days' }),
      moment(),
      '0.16 | -0.02 | -0.99 | -1.69 | silent',
    ],
  ])('weighs as the design says: %s', (_, w, m, table) => {
    const { channel, worth } = channelFor(w, m);
    const numbers = [w.glad, worth.digest, worth.break, worth.now].map((n) => n.toFixed(2));
    expect([...numbers, channel].join(' | ')).toBe(table);
  });

  it.each<[says: string, m: Partial<Moment>]>([
    ['the quiet hours', { quietUntil: NOW + HOUR }],
    ['a meeting', { meetingUntil: NOW + HOUR }],
    ['a day with sixty interruptions', { told: Array(60).fill(NOW - MINUTE) }],
    ['a limit of none a day', { perDay: 0 }],
  ])('says when to leave through %s', (_, o) => {
    expect(channelFor(leaving, moment(o)).channel).toBe('now');
    // The owner's own "Not this kind" is all that makes it quieter.
    expect(channelFor({ ...leaving, most: 'digest' }, moment(o)).channel).toBe('digest');
  });

  it('makes less of what happened hours ago, though quail only sees it now', () => {
    const hoursLater = (hours: number) => channelFor(weighed({ at: NOW - hours * HOUR }), moment()).channel;
    expect([hoursLater(0), hoursLater(6), hoursLater(12)]).toEqual(['break', 'digest', 'silent']);
  });

  it('counts telling it after its time as worth nothing', () => {
    const w = weighed({ glad: 1, by: NOW + HOUR });
    expect(worthOf(w, moment(), 'digest')).toBe(0);
    expect(worthOf(w, moment({ digestAt: NOW + HOUR }), 'digest')).toBeGreaterThan(0);
  });

  it('waits for the end of a meeting when that costs less', () => {
    const w = weighed({ glad: 0.9, loss: 'small', fades: 'minutes' });
    expect(channelFor(w, moment()).channel).toBe('now');
    expect(channelFor(w, moment({ meetingUntil: NOW + 10 * MINUTE })).channel).toBe('break');
  });

  it('says nothing when silence is as good', () => {
    const { channel, worth } = channelFor(weighed({ glad: 1, loss: 'nothing' }), moment());
    expect(worth).toMatchObject({ silent: 0, digest: 0 });
    expect(channel).toBe('silent');
  });

  it('makes each interruption of the last hours cost the next one, and the summary nothing', () => {
    const [none, two] = [[], [NOW, NOW]].map((told) => channelFor(weighed(), moment({ told })).worth);
    expect(none.now - two.now).toBeCloseTo(0.7);
    expect(none.break - two.break).toBeCloseTo(0.7);
    expect(two.digest).toBe(none.digest);
  });

  it.each<[because: Reason, channel: Channel, w: Partial<Weighed>, m: Partial<Moment>]>([
    ['worth', 'break', {}, {}],
    ['worth', 'silent', { glad: 0.1, loss: 'small' }, {}],
    ['asked', 'break', { glad: 0.1, loss: 'small', least: 'break' }, {}],
    ['held-down', 'digest', { most: 'digest' }, {}],
    ['held-down', 'digest', { most: 'digest' }, { quietUntil: NOW + HOUR }],
    ['held-down', 'break', { most: 'break', loss: 'serious', fades: 'minutes' }, {}],
    ['held-down', 'silent', { most: 'silent' }, {}],
    ['quiet-hours', 'digest', {}, { quietUntil: NOW + HOUR }],
    ['quiet-hours', 'digest', {}, { quietUntil: NOW + HOUR, perDay: 0 }],
    ['quiet-hours', 'digest', { least: 'now' }, { quietUntil: NOW + HOUR }],
    ['day-limit', 'digest', {}, { perDay: 0 }],
    // A summary at 18:00 would be too late to be worth a line, and still nothing goes without a trace.
    ['quiet-hours', 'digest', { by: NOW + HOUR }, { quietUntil: NOW + HOUR }],
  ])('says why: %s, %s', (because, channel, w, m) => {
    expect(channelFor(weighed(w), moment(m))).toMatchObject({ because, channel });
  });

  /** One moment and one thing to say, drawn at random, and what is wrong with how it is said. */
  function drawn(random: () => number) {
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)];
    const w: Weighed = {
      glad: random(),
      loss: pick(LOSSES),
      fades: pick(FADES),
      at: NOW - random() * 20 * HOUR,
      ...(random() < 0.3 && { by: NOW + random() * 12 * HOUR }),
      most: pick(CHANNELS),
      least: pick(['silent', 'silent', 'silent', 'digest', 'break', 'now']),
      pressing: random() < 0.05,
    };
    const m = moment({
      digestAt: NOW + random() * 14 * HOUR,
      perDay: Math.floor(random() * 31),
      told: Array.from({ length: Math.floor(random() * 32) }, () => NOW - random() * 20 * HOUR),
      ...(random() < 0.2 && { quietUntil: NOW + 3 * HOUR }),
      ...(random() < 0.2 && { meetingUntil: NOW + HOUR }),
    });
    const { channel } = channelFor(w, m);
    const loud = rank(channel) > rank('digest');
    const wrong = () => {
      if (rank(channel) > rank(w.most)) return 'louder than it may be';
      if (rank(channel) < rank(quieter(w.least, w.most)) && channel !== 'digest') return 'quieter than was asked for';
      if (loud && !w.pressing && m.quietUntil !== undefined) return 'an interruption in the quiet hours';
      if (loud && !w.pressing && m.told.length >= m.perDay) return 'an interruption over the limit of the day';
      if (w.pressing && w.least === 'now' && w.most === 'now' && channel !== 'now') return 'it held back what presses';
      if (w.least !== 'silent') return undefined;
      const oneMore = channelFor(w, { ...m, told: [...m.told, NOW - MINUTE] }).channel;
      if (rank(oneMore) > rank(channel)) return 'one more interruption before it made it louder';
      const lessGlad = channelFor({ ...w, glad: w.glad * 0.7 }, m).channel;
      if (channel === 'silent' && lessGlad !== 'silent') return 'an owner who is less glad to hear it was told';
      if (w.loss === 'nothing' && loud) return 'an interruption for what nobody would miss';
      return undefined;
    };
    return { loud, none: m.perDay === 0 && !w.pressing, wrong: wrong() };
  }

  it('keeps its bounds in 200,000 random moments, with a limit of 0 to 30 a day', () => {
    const random = seeded(7);
    const wrong: string[] = [];
    let [loud, none] = [0, 0];
    for (let i = 0; i < 200_000; i++) {
      const seen = drawn(random);
      if (seen.wrong) wrong.push(`case ${i}: ${seen.wrong}`);
      loud += Number(seen.loud);
      none += Number(seen.none);
    }
    expect(wrong.slice(0, 5)).toEqual([]);
    // The cases mean something only when plenty of them interrupt, and plenty have a limit of none a day.
    expect(loud).toBeGreaterThan(15_000);
    expect(none).toBeGreaterThan(1_500);
  }, 60_000);
});

const ANA: Sender = { address: 'ana@example.com', name: 'Ana', proven: true, known: true };
const STRANGER: Sender = { ...ANA, known: false };
const FORGED: Sender = { ...ANA, proven: false };
const FROM_ANA: Writer = 'mail:ana@example.com';

const SAID: Said = { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours' };
const RULE: Said = { ...SAID, by: 'rule' };
const row = (o: Partial<Row> = {}): Row => ({
  key: 'c1',
  kind: 'reply',
  person: FROM_ANA,
  said: SAID,
  at: NOW,
  ...o,
});
const facts = (o: Partial<Facts> = {}): Facts => ({ sender: ANA, tones: [], ...o });
/** How a row is said at this moment, and why it isn't louder. */
const said = (n: Row, f: Facts, m: Moment = moment()): [Channel, Reason] => {
  const w = weigh(n, f);
  const choice = channelFor(w, m);
  return [choice.channel, reasonOf(w, choice)];
};

describe('weigh', () => {
  it('takes the times and the guess from the row, and how welcome the kind is from the table', () => {
    const by = NOW + HOUR;
    expect(weigh(row({ kind: 'news', by }), facts())).toMatchObject({
      glad: gladOf('sure', NUDGE_KINDS.news.start),
      loss: 'real',
      fades: 'hours',
      at: NOW,
      by,
    });
  });

  describe('what a model or the sorting said about a mail', () => {
    it('may interrupt for somebody the owner has written to', () => {
      expect(weigh(row(), facts())).toMatchObject({ most: 'now', least: 'silent', pressing: false });
      expect(said(row(), facts())).toEqual(['break', 'worth']);
    });

    it('never interrupts on the word of the sorting, and is a line in the summary at least', () => {
      const urgent: Said = { by: 'sort', welcome: 'sure', loss: 'serious', fades: 'minutes' };
      expect(weigh(row({ said: urgent }), facts())).toMatchObject({ most: 'digest', least: 'digest', pressing: false });
      expect(said(row({ said: urgent }), facts())[0]).toBe('digest');
      // Not when the owner asked to hear sooner of the sender either: a look may, sorting doesn't.
      const sooner = facts({ tones: [{ kind: '', person: FROM_ANA, say: 'sooner' }] });
      expect(said(row({ said: urgent }), sooner)[0]).toBe('digest');
    });

    it.each<[Reason, Partial<Facts>]>([
      ['stranger', { sender: STRANGER }],
      ['unproven', { sender: FORGED }],
      ['unproven', { sender: { ...FORGED, known: false } }],
      // Nobody looked up who wrote it.
      ['held-down', { sender: undefined }],
    ])('waits for the summary: %s', (reason, o) => {
      expect(said(row(), facts(o))).toEqual(['digest', reason]);
    });

    it('never lets a stranger, or a forged address, interrupt, whatever it talked the model into', () => {
      const moments = [
        moment(),
        moment({ quietUntil: NOW + HOUR }),
        moment({ meetingUntil: NOW + HOUR }),
        moment({ digestAt: NOW + 24 * HOUR, perDay: 30 }),
      ];
      const loud: string[] = [];
      for (const sender of [STRANGER, FORGED, undefined])
        for (const by of ['model', 'sort'] as const)
          for (const kind of Object.keys(NUDGE_KINDS) as NudgeKind[])
            for (const welcome of WELCOMES)
              for (const loss of LOSSES)
                for (const fades of FADES)
                  for (const m of moments) {
                    const n = row({ kind, said: { by, welcome, loss, fades } });
                    if (rank(said(n, facts({ sender }), m)[0]) > rank('digest'))
                      loud.push(`${kind} ${welcome} ${loss} ${fades}`);
                  }
      expect(loud).toEqual([]);
    });

    it('never passes the quiet hours, though it says it is serious or picks a kind that is not its own', () => {
      const night = moment({ quietUntil: NOW + HOUR });
      const shouting: Said = { ...SAID, loss: 'serious', fades: 'minutes' };
      expect(said(row({ said: shouting }), facts(), night)).toEqual(['digest', 'quiet-hours']);
      expect(said(row({ kind: 'leave', said: shouting }), facts({ accepted: true }), night)[0]).toBe('digest');
    });

    it('gives a line to what the sorting kept, and none to what it dropped', () => {
      const sorted = (loss: Loss): Said => ({ by: 'sort', welcome: 'unlikely', loss, fades: 'days' });
      expect(said(row({ said: sorted('small') }), facts())[0]).toBe('digest');
      expect(said(row({ said: sorted('nothing') }), facts())[0]).toBe('silent');
      expect(said(row({ said: { ...sorted('small'), by: 'model' } }), facts())[0]).toBe('silent');
    });
  });

  describe('what code says by itself', () => {
    const leave = row({ key: 'leave|E1|1000|w', kind: 'leave', person: undefined, said: { ...RULE, loss: 'serious' } });
    const moved = row({ key: 'moved|E1|1000', kind: 'moved', person: undefined, said: RULE });
    const clash = row({ key: 'clash|E1|E2|1000', kind: 'clash', person: undefined, said: RULE });

    it('says when to leave at night and over the limit, and nothing else about an event', () => {
      const night = moment({ quietUntil: NOW + HOUR, perDay: 0 });
      expect(weigh(leave, facts({ accepted: true }))).toMatchObject({ most: 'now', least: 'now', pressing: true });
      expect(said(leave, facts({ accepted: true }), night)[0]).toBe('now');
      expect(said(moved, facts({ accepted: true }), night)).toEqual(['digest', 'quiet-hours']);
      expect(said(clash, facts({ accepted: true }), night)).toEqual(['digest', 'quiet-hours']);
    });

    it.each([
      ['leave', leave],
      ['moved', moved],
      ['clash', clash],
    ])('keeps "%s" for the summary while the owner has not said yes to the event', (_, n) => {
      expect(said(n, facts({ accepted: true }))[0]).not.toBe('digest');
      for (const accepted of [false, undefined]) {
        expect(said(n, facts({ accepted }))).toEqual(['digest', 'invitation']);
        expect(weigh(n, facts({ accepted })).pressing).toBe(false);
      }
    });

    it('never drops a time to leave, though the summary comes too late for it', () => {
      const soon = { ...leave, said: { ...leave.said, fades: 'minutes' }, by: NOW + 10 * MINUTE } as const;
      expect(said(soon, facts({ accepted: false }))).toEqual(['digest', 'invitation']);
      expect(weigh({ ...soon, shown: NOW }, facts({ accepted: true })).least).toBe('now');
      expect(weigh(moved, facts({ accepted: true })).least).toBe('silent');
    });

    it.each<[key: string, kind: NudgeKind, most: Channel]>([
      ['bounce|a@example.com', 'follow', 'now'],
      ['follow|a@example.com', 'follow', 'digest'],
      ['old|t1', 'reply', 'digest'],
      ['want|3|missing', 'want', 'now'],
      ['want|3|c1', 'want', 'digest'],
      // A sender picks the id of their mail.
      ['want|3|missing@example.com', 'want', 'digest'],
      ['c1', 'reply', 'digest'],
      ['a rule nobody told weigh about', 'news', 'digest'],
    ])('lets a row "%s" (%s) be at most %s', (key, kind, most) => {
      expect(weigh(row({ key, kind, said: RULE }), facts()).most).toBe(most);
    });

    it('takes a key of code for one only when code made the row', () => {
      expect(weigh(row({ key: 'bounce|a@example.com', kind: 'follow' }), facts({ sender: STRANGER })).most).toBe(
        'digest',
      );
    });
  });

  describe('a mail that meets a wish', () => {
    const wish = { channel: 'now', who: 'example.com', told: false, woken: 0 } as const;
    const night = moment({ quietUntil: NOW + HOUR });
    const met = row({ kind: 'want' });

    it('is as loud as the owner asked, at night too, from the proven domain they named', () => {
      expect(weigh(met, facts({ wish, sender: STRANGER }))).toMatchObject({
        most: 'now',
        least: 'now',
        pressing: true,
      });
      expect(said(met, facts({ wish, sender: STRANGER }), night)[0]).toBe('now');
    });

    it('is said between two things when they asked for that, however little the formula makes of it', () => {
      const little: Said = { ...SAID, welcome: 'unlikely', loss: 'small' };
      const soon = facts({ wish: { ...wish, channel: 'break' } });
      expect(said(row({ kind: 'want', said: little }), soon)).toEqual(['break', 'asked']);
      expect(said(row({ kind: 'want', said: little }), soon, night)[0]).toBe('digest');
      // What sorting wrote is no reason to interrupt, wish or not: the look into it is.
      expect(said(row({ kind: 'want', said: { ...little, by: 'sort' } }), soon)[0]).toBe('digest');
    });

    it('stays in the summary when they asked for the summary, and says that this was their wish', () => {
      expect(said(met, facts({ wish: { ...wish, channel: 'digest' } }))).toEqual(['digest', 'asked']);
    });

    it.each<[Reason, Partial<Facts>]>([
      ['unproven', { wish, sender: FORGED }],
      ['stranger', { wish: { ...wish, who: 'Ana', told: true }, sender: STRANGER }],
      ['held-down', { wish, sender: undefined }],
    ])('is for the summary: %s', (reason, o) => {
      expect(said(met, facts(o))).toEqual(['digest', reason]);
    });

    it('waits for a pause, and for the morning, when a stranger only calls themselves that', () => {
      const named = facts({ wish: { ...wish, who: 'Ana' }, sender: STRANGER });
      expect(weigh(met, named)).toMatchObject({ most: 'break', least: 'break', pressing: false });
      expect(said(met, named, night)).toEqual(['digest', 'quiet-hours']);
    });

    it('fits nobody by name when the wish names nobody', () => {
      const anybody = { ...wish, who: undefined };
      expect(weigh(met, facts({ wish: anybody, sender: STRANGER })).most).toBe('break');
      expect(weigh(met, facts({ wish: anybody }))).toMatchObject({ most: 'now', pressing: true });
    });

    it('waits for a pause when no model could read the mail, so nobody knows yet that it is the one', () => {
      const unread = row({ key: 'c1', kind: 'want', said: RULE });
      expect(weigh(unread, facts({ wish }))).toMatchObject({ most: 'break', least: 'break', pressing: false });
      expect(weigh(unread, facts({ wish: { ...wish, channel: 'digest' } })).most).toBe('digest');
    });

    it('is told though they read it elsewhere, or quail already did something about it', () => {
      expect(weigh(met, facts({ wish, elsewhere: 'read', did: true })).most).toBe('now');
      expect(weigh(met, facts({ wish, elsewhere: 'gone' })).most).toBe('digest');
    });

    it('says that nothing came, though the wish it is about comes with it', () => {
      const missing = row({ key: 'want|3|missing', kind: 'want', person: undefined, said: RULE });
      expect(said(missing, facts({ wish, sender: undefined }))).toEqual(['break', 'worth']);
    });
  });

  it.each<[Reason, Partial<Facts>]>([
    ['old', { old: true }],
    ['read', { elsewhere: 'read' }],
    ['held-down', { elsewhere: 'gone' }],
    ['standing-yes', { did: true }],
    ['tone', { tones: [{ kind: 'reply', person: '', say: 'digest' }] }],
  ])('is no interruption any more: %s', (reason, o) => {
    expect(said(row(), facts(o))).toEqual(['digest', reason]);
  });

  it("names the owner's own word first when more than one thing holds it down", () => {
    const tones: Tone[] = [{ kind: 'reply', person: '', say: 'digest' }];
    expect(said(row(), facts({ tones, sender: STRANGER, old: true }))).toEqual(['digest', 'tone']);
  });

  describe('what the owner pressed', () => {
    const tone = (say: Tone['say']) => facts({ tones: [{ kind: 'reply', person: FROM_ANA, say }] });
    const dull = row({ said: { ...SAID, welcome: 'unlikely', loss: 'small' } });

    it.each(['never', 'unread'] as const)('keeps quiet after "%s"', (say) => {
      expect(said(row(), tone(say))).toEqual(['silent', 'tone']);
    });

    it('makes even "time to leave" quieter, which nothing else does', () => {
      const leave = row({ key: 'leave|E1|1|w', kind: 'leave', person: undefined, said: RULE });
      const tones: Tone[] = [{ kind: 'leave', person: '', say: 'digest' }];
      expect(said(leave, facts({ accepted: true, tones }))).toEqual(['digest', 'tone']);
      expect(weigh(leave, facts({ accepted: true, tones })).pressing).toBe(false);
    });

    it('tells them sooner, but not on the word of somebody who only says they are Ana', () => {
      expect(said(dull, facts())[0]).toBe('silent');
      expect(said(dull, tone('sooner'))).toEqual(['break', 'asked']);
      expect(said(dull, { ...tone('sooner'), sender: FORGED })[0]).toBe('digest');
    });

    it('comes back after Later at the next pause', () => {
      expect(said({ ...dull, shown: NOW - 2 * HOUR }, facts())[0]).toBe('break');
      expect(said({ ...dull, shown: NOW - 2 * HOUR }, facts({ sender: STRANGER }))[0]).toBe('digest');
    });

    it('answers at once what they pressed for and wait for, whoever it is about and whatever the hour', () => {
      const asked = { ...dull, said: { ...dull.said, asked: true } } as const;
      const night = moment({ quietUntil: NOW + HOUR, perDay: 0 });
      expect(said(asked, facts({ sender: STRANGER, old: true }), night)[0]).toBe('break');
      // However urgent the model finds it: a notification without sound is enough for who is waiting.
      const urgent = { ...asked, said: { ...asked.said, welcome: 'sure', loss: 'serious', fades: 'minutes' } } as const;
      expect(said(urgent, facts())[0]).toBe('break');
    });

    it.each<Writer>(['mail:l@home.example', 'domain:home.example'])(
      'keeps quiet about a whole domain, also when only the domain is proven: %s',
      (person) => {
        const sender: Sender = { address: 'l@home.example', proven: true, known: true };
        const tones: Tone[] = [{ kind: '', person: '@home.example', say: 'never' }];
        expect(said(row({ person }), facts({ sender }))).toEqual(['break', 'worth']);
        expect(said(row({ person }), facts({ sender, tones }))).toEqual(['silent', 'tone']);
      },
    );
  });
});

describe('toneFor', () => {
  const tones: Tone[] = [
    { kind: 'reply', person: '', say: 'digest' },
    { kind: '', person: '@example.com', say: 'never' },
    { kind: '', person: FROM_ANA, say: 'sooner' },
    { kind: 'reply', person: '@example.com', say: 'digest' },
    { kind: 'reply', person: FROM_ANA, say: 'never' },
  ];
  it('takes the one for the kind and the person, then the person, then the kind', () => {
    // Each time the one that was found is taken away.
    const order = [4, 3, 2, 1, 0].map((left) => toneFor(tones.slice(0, left + 1), 'reply', FROM_ANA));
    expect(order).toEqual(['never', 'digest', 'sooner', 'never', 'digest']);
  });

  it('takes what was said of a domain for somebody there whose own address nothing proves', () => {
    const [ofKind, ofDomain, ofAna, ofBoth] = tones;
    expect(toneFor(tones, 'reply', 'domain:example.com')).toBe('digest');
    expect(toneFor([ofKind, ofDomain], 'reply', 'domain:example.com')).toBe('never');
    expect(toneFor([ofKind, ofAna], 'reply', 'domain:example.com')).toBe('digest');
    expect(toneFor([ofDomain, ofAna, ofBoth], 'reply', 'domain:notexample.com')).toBeUndefined();
  });

  it('finds none for another kind, another person or another domain', () => {
    const [ofKind, ofDomain, ofAna] = tones;
    expect(toneFor([ofKind], 'money', FROM_ANA)).toBeUndefined();
    expect(toneFor([ofAna], 'reply', 'mail:bob@example.com')).toBeUndefined();
    expect(toneFor([ofDomain], 'reply', 'mail:ana@notexample.com')).toBeUndefined();
    expect(toneFor([ofDomain, ofAna], 'reply', undefined)).toBeUndefined();
    // Nothing proves who organises an event, so what was said of a domain's mail is not said of it.
    expect(toneFor([ofDomain], 'moved', 'event:ana@example.com')).toBeUndefined();
    expect(toneFor([], 'reply', FROM_ANA)).toBeUndefined();
  });
});

/** So the page, a test or a second process can ask the same questions and get the same answers. */
it('works from its arguments alone: the files load each other, types, and zod for the shape of an answer', () => {
  const folder = join(__dirname, '..', 'src', 'initiative');
  const pure = ['kinds', 'when', 'moment', 'gate', 'whose', 'weigh', 'why', 'rules', 'sort'];
  expect(readdirSync(folder)).toEqual(expect.arrayContaining(pure.map((name) => `${name}.ts`)));
  const loads = pure.flatMap((name) =>
    [...readFileSync(join(folder, `${name}.ts`), 'utf8').matchAll(/^(?:import|export)(?! type)[^;]*? from '([^']+)'/gm)]
      .map((m) => m[1])
      .filter((module) => !pure.includes(module.replace('./', ''))),
  );
  expect(loads).toEqual(['zod']);
});
