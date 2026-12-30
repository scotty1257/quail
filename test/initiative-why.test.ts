import { describe, expect, it } from 'vitest';
import { type Explained, type WhyFacts, whyWords } from '../src/initiative/why';

/** On 28 December 2026 by this machine's clock, as the owner reads it. */
const at = (hour: number, minute = 0, day = 28) => new Date(2026, 11, day, hour, minute).getTime();
const ON_THIS_MAC = { model: 'ornith-35b' } as const;

/** Ana's question about lunch, as in spec-initiative 1.1. */
const LUNCH: Explained = {
  said: { by: 'model', welcome: 'sure', loss: 'real', fades: 'hours', ...ON_THIS_MAC },
  channel: 'break',
  weighed: { because: 'worth', meetingUntil: at(10, 45) },
  at: at(10),
  shown: at(10, 47),
};
const FACTS: WhyFacts = {
  digestAt: at(18),
  meeting: 'Planning',
  mails: [
    { from: 'ana@example.com', at: at(9, 12) },
    { from: 'ana@example.com', at: at(10) },
  ],
  looked: ['when you are free on Thursday'],
  here: true,
};
/** What stays when nothing is known of it but who judged. */
const PLAIN: Explained = { said: { ...LUNCH.said, loss: 'small' }, channel: 'digest', at: at(10) };

const why = (o: Partial<Explained>, f: WhyFacts = {}) => whyWords({ ...PLAIN, ...o }, f).join('\n');
const held = (because: NonNullable<Explained['weighed']>['because'], f: WhyFacts = {}, o: Partial<Explained> = {}) =>
  why({ weighed: { because }, ...o }, f).split('\n')[0];

describe('whyWords', () => {
  it('says about lunch with Ana what the design says', () => {
    expect(whyWords(LUNCH, FACTS)).toEqual([
      'You would mind missing it. It loses its use within hours, so the summary at 18:00 was too late.',
      'You were in Planning until 10:45, so quail waited for that.',
      'It read: two mails from ana@example.com, 9:12 and 10:00; when you are free on Thursday. Judged by ornith-35b on this Mac.',
    ]);
  });

  it('says about the way to the dentist what the design says', () => {
    const leave: Explained = {
      said: { by: 'rule', welcome: 'sure', loss: 'serious', fades: 'minutes' },
      channel: 'now',
      weighed: { because: 'worth' },
      at: at(13, 10),
      by: at(13, 30),
      shown: at(13, 10),
    };
    const way = { from: 'Storgatan 1', seconds: 24 * 60, by: 'car' } as const;
    expect(whyWords(leave, { digestAt: at(18), way })).toEqual([
      'You would really mind missing it. It is no use after 13:30.',
      '24 minutes by car from Storgatan 1, a quarter more to be safe, and ten minutes to spare. Worked out by code.',
    ]);
  });

  it.each([
    ['foot', 60, '1 minute on foot from'],
    ['foot', 9 * 60, '9 minutes on foot from'],
    ['bike', 89, '1 minute by bike from'],
  ] as const)('says how far it is: by %s, %i seconds', (by, seconds, words) => {
    expect(why({}, { way: { from: 'Storgatan 1', seconds, by } })).toContain(`${words} Storgatan 1, a quarter more`);
  });

  describe('what it would cost to miss it', () => {
    it.each([
      ['serious', 'You would really mind missing it.'],
      ['real', 'You would mind missing it.'],
    ] as const)('%s', (loss, sentence) => {
      expect(why({ said: { ...PLAIN.said, loss } })).toContain(sentence);
    });

    it.each(['small', 'nothing'] as const)('claims nothing when it is %s', (loss) => {
      expect(why({ said: { ...PLAIN.said, loss } })).toBe('Judged by ornith-35b.');
    });

    it('gives the day of an end that is not today', () => {
      expect(why({ by: at(9, 5, 31) })).toContain('It is no use after 31 December, 9:05.');
      // Said the morning after it came: the day it was said is what "13:30" is read by.
      expect(why({ at: at(23, 50, 27), shown: at(8, 5), by: at(13, 30) })).toContain('It is no use after 13:30.');
    });
  });

  describe('why it could not wait for the summary', () => {
    const late = (o: Partial<Explained>, f: WhyFacts = { digestAt: at(18) }) => why({ channel: 'break', ...o }, f);

    it('says so when half of its use would have been gone by then', () => {
      expect(late({})).toContain('It loses its use within hours, so the summary at 18:00 was too late.');
      expect(late({ said: { ...PLAIN.said, fades: 'minutes' } })).toContain('It loses its use within minutes');
      expect(late({}, { digestAt: at(14) })).toContain('so the summary at 14:00 was too late.');
      expect(late({}, { digestAt: at(8, 0, 29) })).toContain('so the summary at 29 December, 8:00 was too late.');
    });

    it.each<[string, Partial<Explained>, WhyFacts]>([
      ['the summary would have been soon enough', { said: { ...PLAIN.said, fades: 'days' } }, { digestAt: at(18) }],
      ['the summary was near', {}, { digestAt: at(13, 59) }],
      ['it waited for the summary', { channel: 'digest' }, { digestAt: at(18) }],
      ['no summary is known', {}, {}],
    ])('says nothing of it when %s', (_, o, f) => {
      expect(late(o, f)).not.toContain('the summary');
    });
  });

  describe('the meeting it waited for', () => {
    const waited = (o: Partial<Explained>, f: WhyFacts = {}) => why({ ...LUNCH, ...o }, f);

    it('does without the title of one that is not in the calendar any more', () => {
      expect(waited({})).toContain('You were in a meeting until 10:45, so quail waited for that.');
    });

    it.each<[string, Partial<Explained>]>([
      ['it was said at once', { channel: 'now' }],
      ['it was said before the end', { shown: at(10, 30) }],
      ['it was not said yet', { shown: undefined }],
      ['no meeting was on', { weighed: { because: 'worth' } }],
    ])('says nothing of it when %s', (_, o) => {
      expect(waited(o, { meeting: 'Planning' })).not.toContain('waited');
    });
  });

  it('gives back the words of the wish it meets, however loud it was in the end', () => {
    const wish = 'the invoice from vattenfall.se';
    for (const channel of ['digest', 'break', 'now'] as const)
      expect(why({ channel, weighed: { because: 'asked' } }, { wish })).toContain(
        'You asked to be told: "the invoice from vattenfall.se".',
      );
    // Quail keeps to "asked" for a line of the sorting's too, and the owner asked for none of those.
    expect(held('asked')).toBe('Judged by ornith-35b.');
  });

  describe('why it was not louder', () => {
    it.each<[Parameters<typeof held>[0], WhyFacts, string]>([
      ['quiet-hours', {}, 'It came during your quiet hours.'],
      ['day-limit', { times: 6 }, 'Quail had already interrupted you 6 times that day.'],
      ['day-limit', { times: 1 }, 'Quail had already interrupted you once that day.'],
      ['stranger', {}, "You have never written to them, so it didn't interrupt you."],
      [
        'unproven',
        { from: 'ana@example.com' },
        "Quail couldn't check that it really comes from ana@example.com, so it didn't interrupt you.",
      ],
      ['unproven', {}, "Quail couldn't check who it really comes from, so it didn't interrupt you."],
      ['invitation', {}, "You haven't said yes to this event, so it didn't interrupt you."],
      ['old', {}, 'It was already a day old when quail saw it.'],
      ['read', {}, 'You had read it already.'],
      ['tone', {}, 'You said this can wait for the summary.'],
      ['standing-yes', {}, 'Quail did it by itself, so it only tells you.'],
    ])('%s', (because, f, sentence) => {
      expect(held(because, f)).toBe(sentence);
    });

    it('does not say that something can wait when the owner never wants to hear of it', () => {
      expect(held('tone', {}, { channel: 'silent' })).toBe("You said you don't want to hear of this.");
    });

    it.each(['stranger', 'unproven', 'invitation'] as const)(
      'does not say that it did not interrupt when it did: %s',
      (because) => {
        expect(why({ channel: 'break', weighed: { because } }, { from: 'ana@example.com' })).not.toContain('interrupt');
      },
    );

    it.each(['worth', 'held-down', 'day-limit'] as const)('has nothing to add for "%s" alone', (because) => {
      expect(held(because)).toBe('Judged by ornith-35b.');
    });
  });

  describe('what it had read', () => {
    const mail = (hour: number, from = 'ana@example.com', day = 28) => ({ from, at: at(hour, 12, day) });

    it.each<[WhyFacts, string]>([
      [{ mails: [mail(9)] }, 'It read: a mail from ana@example.com, 9:12.'],
      [
        { mails: [mail(9)], looked: ['when you are free on Thursday'] },
        'It read: a mail from ana@example.com, 9:12; when you are free on Thursday.',
      ],
      [{ looked: ['your open reminders'] }, 'It read: your open reminders.'],
      [
        { mails: [mail(10), mail(8, 'bob@example.com'), mail(9), mail(7)] },
        'It read: three mails from ana@example.com, 7:12, 9:12 and 10:12; a mail from bob@example.com, 8:12.',
      ],
      [{ mails: [mail(9, undefined, 21)] }, 'It read: a mail from ana@example.com, 21 December, 9:12.'],
      [
        { mails: Array.from({ length: 6 }, (_, i) => mail(i)) },
        'It read: six mails from ana@example.com, 0:12, 1:12, 2:12, 3:12, 4:12 and 5:12.',
      ],
      [
        { mails: Array.from({ length: 7 }, (_, i) => mail(i)) },
        'It read: 7 mails from ana@example.com, the last at 6:12.',
      ],
      [
        { mails: Array.from({ length: 11 }, (_, i) => mail(i)) },
        'It read: 11 mails from ana@example.com, the last at 10:12.',
      ],
    ])('%o', (f, sentence) => {
      expect(why({}, f)).toBe(`${sentence} Judged by ornith-35b.`);
    });
  });

  it.each([
    [{ by: 'model', ...ON_THIS_MAC }, true, 'Judged by ornith-35b on this Mac.'],
    [{ by: 'sort', ...ON_THIS_MAC }, true, 'Judged by ornith-35b on this Mac.'],
    [{ by: 'model', model: 'claude-sonnet-5' }, false, 'Judged by claude-sonnet-5.'],
    [{ by: 'model', model: undefined }, true, 'Judged by a model.'],
    [{ by: 'sort', model: undefined }, true, 'Worked out by code.'],
    [{ by: 'rule', model: undefined }, true, 'Worked out by code.'],
  ] as const)('says who judged: %o, on this Mac: %s', (said, here, sentence) => {
    expect(why({ said: { ...PLAIN.said, ...said } }, { here })).toBe(sentence);
  });
});
