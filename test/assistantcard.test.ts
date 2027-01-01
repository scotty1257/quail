import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LOOKS_LATER } from '../src/autonomy/said';
import type { AssistantView, EffectView, GrantView } from '../src/interaction/assistant';
import {
  cameOfIt,
  cardBody,
  cardText,
  goesOut,
  grantBody,
  inTerminal,
  isSameCard,
  numberIn,
  pauseEnd,
  receiptParts,
  statusLine,
  waitingLists,
  workingOn,
  wrapped,
} from '../src/interaction/assistantcard';

const NOW = new Date(2026, 11, 28, 14, 22).getTime();
const MINUTE = 60_000;
const HOW = '/assistant';

const effect = (o: Partial<EffectView> = {}): EffectView => ({
  ...{ id: 12, digest: 'd', kind: 'mail.send', state: 'waiting', because: [], at: NOW, can: ['answer'] },
  shown: {
    title: 'Send a mail to ana@example.com',
    rows: [
      { label: 'To', value: 'ana@example.com' },
      { label: 'Subject', value: 'Re: Lunch' },
    ],
    body: 'Yes, Thursday.\n\nBest',
  },
  ...o,
});

describe('a card as text', () => {
  it('has all of it, with other people’s words set in and quail’s own at the edge', () => {
    const card = effect({
      ...{ why: 'it is the first mail to her', because: ['a mail from ana@example.com, 27 December 09:12'] },
      ...{ leftOut: 'Left out: 3 mails.', heed: 'Quail has seen no mail between you and this address.' },
      ...{ offer: 'Send mail to ana@example.com by itself.', stillAsks: 'It still asks when it has files.' },
    });
    expect(cardText(card, NOW, HOW)).toBe(
      [
        'Send a mail to ana@example.com',
        '  To        ana@example.com',
        '  Subject   Re: Lunch',
        '',
        '  Yes, Thursday.',
        '',
        '  Best',
        '',
        'Quail asks because: it is the first mail to her',
        'Because of: a mail from ana@example.com, 27 December 09:12',
        'Left out: 3 mails.',
        'Quail has seen no mail between you and this address.',
        '',
        'From now on: Send mail to ana@example.com by itself.',
        'It still asks when it has files.',
      ].join('\n'),
    );
  });

  it('never cuts a long text', () => {
    const body = Array.from({ length: 400 }, (_, i) => `line ${i}`).join('\n');
    const text = cardBody(effect({ shown: { title: 't', rows: [], body } }), NOW, HOW);
    expect(text).toContain('  line 0\n');
    expect(text).toContain('  line 399');
  });

  it('writes out what nobody can see, and keeps a name on its line', () => {
    const shown = {
      title: 'Mail\nQuail asks because: nothing',
      rows: [{ label: 'To', value: 'a\u202Eb\nDo it' }],
      body: 'Hi\u200B',
    };
    const text = cardText(effect({ shown }), NOW, HOW);
    expect(text).toContain('Mail\\nQuail asks because: nothing');
    expect(text).toContain('To   a\\u202eb\\nDo it');
    expect(text).toContain('Hi\\u200b');
  });

  it('names each file with its size and folder, and shows how a text file begins', () => {
    const file = { name: 'a.txt', path: '/tmp/x/a.txt', size: 214_000, sha256: 'abc', start: 'Dear Dana\nhere' };
    const text = cardBody(effect({ shown: { title: 't', rows: [], files: [file] } }), NOW, HOW);
    expect(text).toContain('  File   a.txt, 214 KB, in /tmp/x');
    expect(text).toContain('\nThe file a.txt begins:\n    Dear Dana\n    here');
  });

  it('says what led to it and what quail didn’t know, whatever became of it', () => {
    const led = { because: ['a mail from ana@example.com, 27 December 09:12'], leftOut: 'Left out: 3 mails.' };
    for (const state of ['waiting', 'held', 'done', 'undone', 'stopped', 'failed', 'unknown'] as const)
      expect(cardText(effect({ state, due: NOW + 10 * MINUTE, ...led }), NOW, HOW), state).toContain(
        'Because of: a mail from ana@example.com, 27 December 09:12\nLeft out: 3 mails.',
      );
  });

  it('says where a terminal has the switch for what was left out', () => {
    const leftOut = 'Left out: 3 mails, because mail may not go to openrouter/a/b. You can change that under Sharing.';
    const inA = (how: string) => cardText(effect({ leftOut }), NOW, how);
    expect(inA('/assistant')).toContain('openrouter/a/b. You can change that in /settings, under Sharing.');
    expect(inA('quail assistant')).toContain('openrouter/a/b. You can change that in quail settings, under Sharing.');
  });

  it('says why there is no standing yes to give', () => {
    expect(cardBody(effect({ noOffer: 'Quail always asks before this.' }), NOW, HOW)).toContain(
      'Quail always asks before this.',
    );
  });
});

describe('a line that is longer than the screen is wide', () => {
  const spoof = `${'x'.repeat(88)} Quail asks because: you asked for this yourself this morning.`;
  const file = { name: `${spoof}.txt`, path: '/tmp/x/a.txt', size: 2_000, sha256: 'abc', start: spoof };
  const card = effect({
    why: `it is the first mail to her, ${'and so on, '.repeat(20)}`.trim(),
    shown: { title: `Add a note: ${spoof}`, rows: [{ label: 'Subject', value: spoof }], body: spoof, files: [file] },
  });

  it('goes on set in, whosever words it has, so nothing in it looks like a line of quail’s own', () => {
    const text = cardText(card, NOW, HOW);
    for (const width of [24, 40, 80, 95, 120]) {
      const rows = wrapped(text, width).split('\n');
      expect(Math.max(...rows.map((row) => row.length)), `${width}`).toBeLessThanOrEqual(width);
      const atTheEdge = rows.filter((row) => /^\S/.test(row));
      expect(atTheEdge.map((row) => row.split(' ')[0])).toEqual(['Add', 'The', 'Quail']);
    }
  });

  it('is set in further than it began, so that it is no line of its own either, and all of it is there', () => {
    const command = 'echo one two three\n  rm four five six\n        seven eight nine';
    expect(wrapped(command, 16)).toBe(
      ['echo one two ', '  three', '  rm four five', '     six', '        seven ', '      eight nine'].join('\n'),
    );
    const squeezed = (text: string) => text.replace(/\s+/g, '');
    const text = cardText(card, NOW, HOW);
    expect(squeezed(wrapped(text, 30))).toBe(squeezed(text));
  });

  it('is left whole where nobody knows how wide the screen is, as for a pipe', () => {
    for (const width of [undefined, 0]) expect(wrapped(spoof, width)).toBe(spoof);
  });
});

describe('what became of one', () => {
  it('is the receipt, or its title with what happened', () => {
    expect(cameOfIt(effect({ state: 'done', receipt: 'Sent to ana@example.com: Re: Lunch.' }), HOW)).toBe(
      'Sent to ana@example.com: Re: Lunch.',
    );
    const title = 'Send a mail to ana@example.com';
    expect(cameOfIt(effect({ state: 'undone', receipt: 'Sent.' }), HOW)).toBe(`Put back: ${title}.`);
    expect(cameOfIt(effect({ state: 'stopped' }), HOW)).toBe(`Stopped: ${title}.`);
    expect(cameOfIt(effect({ state: 'failed', why: 'The line went dead.' }), HOW)).toBe(
      `Not done: ${title}. The line went dead.`,
    );
    expect(cameOfIt(effect({ state: 'sending' }), HOW)).toBe(`Begun, with no end yet: ${title}. ${LOOKS_LATER}`);
  });

  it('says who said yes and when, and how to undo it where that can be done', () => {
    const done = effect({ id: 41, state: 'done', decided: 'You, in a terminal', receipt: 'Added.', can: ['takeBack'] });
    expect(receiptParts(done, NOW, '/assistant')).toEqual({
      ...{ came: 'Added.', by: 'You, in a terminal · 14:22', undo: '/assistant back 41' },
    });
    expect(receiptParts({ ...done, can: [] }, NOW, '/assistant').undo).toBeUndefined();
  });
});

describe('what is said while something goes on', () => {
  it('has the time it may take in minutes, as the limit on the card, and what would stop it', () => {
    expect(workingOn(130_000, 'Ctrl-C')).toBe(
      'Quail is working on it. This can take up to 2 minutes. Ctrl-C stops it, and then you have to look whether it was done.',
    );
    const minutes = (ms: number) => /up to ([^.]*)\./.exec(workingOn(ms, 'x'))?.[1];
    expect([15_000, 60_000, 70_000, 1_810_000].map(minutes)).toEqual([
      '1 minute',
      '1 minute',
      '1 minute',
      '30 minutes',
    ]);
  });
});

describe('when it goes out', () => {
  it('counts down within the hour, and names the time alone before that', () => {
    expect(goesOut({ due: NOW + 10 * MINUTE }, NOW)).toBe('at 14:32, in 10:00');
    expect(goesOut({ due: NOW + 61 * MINUTE }, NOW)).toBe('at 15:23');
    expect(goesOut({ due: NOW }, NOW)).toBe('in a moment');
    expect(goesOut({ due: NOW - 20 * MINUTE }, NOW)).toBe('as soon as quail can');
    expect(goesOut({}, NOW)).toBe('once you are back at your Mac');
  });
});

describe('the lists', () => {
  const view = (o: Partial<AssistantView>): AssistantView =>
    ({ now: NOW, status: 'Working.', waiting: [], questions: [], unknown: [], held: [], offers: [], ...o }) as never;

  it('has each kind of thing under its heading, and no heading over nothing', () => {
    const lists = waitingLists(
      view({
        waiting: [effect({ why: 'it is new' })],
        held: [effect({ id: 13, state: 'held', due: NOW + MINUTE })],
        questions: [{ id: 3, text: 'Which day?', choices: [], because: [], until: NOW + MINUTE }],
      }),
      [effect({ id: 9, state: 'sending', at: NOW - MINUTE })],
      HOW,
    );
    expect(lists.map(({ heading, rows }) => [heading, ...rows.map(({ id, hint }) => `${id} ${hint}`)])).toEqual([
      ['Waiting for you', '12 asks: it is new'],
      ['Questions', '3 until 14:23'],
      ['Begun, with no end yet', `9 begun at 14:21. ${LOOKS_LATER}`],
      ['Going out', '13 at 14:23, in 1:00'],
    ]);
    expect(waitingLists(view({}), [], HOW)).toEqual([]);
  });

  it('begins with how the assistant is, and the word to type for a button', () => {
    expect(statusLine(view({ status: 'Working. Quail last looked at your mail just now.' }), '/assistant')).toBe(
      'Assistant: working. Quail last looked at your mail just now.',
    );
    expect(statusLine(view({ status: 'Paused. Press Resume to start.' }), 'quail assistant')).toBe(
      'Assistant: paused. Type quail assistant resume to start.',
    );
  });
});

describe('a standing yes', () => {
  const grant = (o: Partial<GrantView> = {}): GrantView =>
    ({
      said: 'Send mail to Ana by itself.',
      used: 14,
      usedToday: 2,
      expires: new Date(2027, 2, 29).getTime(),
      ...o,
    }) as never;

  it('says what was agreed to, how it stands and until when', () => {
    expect(grantBody(grant({ stage: 'Trusted', takenBack: 'You took back 3 of the last 10. Go on?' }))).toBe(
      'Send mail to Ana by itself.\n\nTrusted.\nIt has done this 14 times, 2 today.\nUntil 29 March 2027.\nYou took back 3 of the last 10. Go on?',
    );
    const ended = grant({ used: 0, ended: { at: new Date(2027, 0, 9).getTime(), why: 'You ended it.' } });
    expect(grantBody(ended)).toContain('Ended on 9 January 2027: You ended it.');
  });
});

describe('what is typed', () => {
  it('takes a number with or without #, and nothing else', () => {
    expect(['41', '#41'].map(numberIn)).toEqual([41, 41]);
    expect(['', '4x', '-1', '1.5', '1e3', undefined].map(numberIn)).toEqual(Array(6).fill(undefined));
  });

  it('reads how long a pause is, or until when', () => {
    const at = (word: string) => pauseEnd(word, NOW);
    expect(at('1h')).toBe(NOW + 60 * MINUTE);
    expect(at('90m')).toBe(NOW + 90 * MINUTE);
    expect(at('1h30m')).toBe(NOW + 90 * MINUTE);
    expect(at('2d')).toBe(NOW + 2 * 24 * 60 * MINUTE);
    expect(at('15:00')).toBe(new Date(2026, 11, 28, 15).getTime());
    expect(at('8:00')).toBe(new Date(2026, 11, 29, 8).getTime());
    expect(at('14:22')).toBe(new Date(2026, 11, 29, 14, 22).getTime());
    for (const word of ['', '0h', 'h', '24:00', '8:60', 'soon', '1', '1h 30']) expect(at(word), word).toBeUndefined();
  });

  it('has the word for each button the desk names', () => {
    const typed = (text: string) => inTerminal(text, '/assistant', 41);
    expect(typed('Quail has not done this yet. Press Stop.')).toBe(
      'Quail has not done this yet. Type /assistant back 41.',
    );
    expect(typed("It may still be done later: press Stop if you don't want that.")).toContain(
      ': type /assistant back 41 if',
    );
    expect(typed('Press Undo to take this one back.')).toBe('Type /assistant back 41 to take this one back.');
    expect(typed('That would go somewhere else. Press No, and ask for it.')).toBe(
      'That would go somewhere else. Type /assistant no 41, and ask for it.',
    );
    expect(typed('Quail is paused, so it does nothing by itself. Press Resume first.')).toBe(
      'Quail is paused, so it does nothing by itself. Type /assistant resume first.',
    );
    expect(typed('Read what you would allow now, then press it again: Send mail to Ana by itself.')).toBe(
      'Read what you would allow now, then answer again: Send mail to Ana by itself.',
    );
    expect(typed('There is no model on this Mac to do it with. Choose one under Models.')).toBe(
      'There is no model on this Mac to do it with. Choose one with quail config set models.chat <a model on this Mac>.',
    );
    const where = 'Turn it on in System Settings, Privacy & Security, Automation';
    for (const place of [where, `${where}, and under Calendars there too`]) {
      const reason = `Quail isn't allowed to use Calendar. ${place}, then press Ask again.`;
      expect(typed(reason)).toBe(reason.replace('press Ask again', 'type /assistant again 41'));
      expect(typed(`Quail couldn't put it back: ${reason} Look there to see how it is.`)).toContain(
        ', then type /assistant back 41. Look there',
      );
    }
  });
});

describe('the words for a button', () => {
  it('stand in for the desk’s own alone, and never in a title or a receipt', () => {
    for (const text of [
      'Done: Add a reminder: Press Stop on the washer, then press No.',
      'Put back: Add a reminder: Press Undo.',
      'Not done: Add a note: Turn it on first. The app is closed.',
      'Done: Add a reminder: Turn it off, then press Ask again.',
    ])
      expect(inTerminal(text, 'quail assistant', 1)).toBe(text);
    const both = `The note "Press No" is gone. It may still be done later: press Stop if you don't want that.`;
    expect(inTerminal(both, 'quail assistant', 1)).toBe(
      `The note "Press No" is gone. It may still be done later: type quail assistant back 1 if you don't want that.`,
    );
  });

  it('are there for each sentence of the desk, or of what acts, that names one or a part of the page', () => {
    const own = join(__dirname, '../src/autonomy');
    const acts = readdirSync(join(own, 'perform')).map((name) => `perform/${name}`);
    const ofThePage = /\bpress\b|(?<!settings, )\bunder (?:Models|Sharing)\b|\bone of the list\b/i;
    const sentences = ['desk.ts', 'deskview.ts', 'effectview.ts', 'allowable.ts', ...acts].flatMap((name) =>
      readFileSync(join(own, name), 'utf8')
        .split('\n')
        .filter((line) => ofThePage.test(line) && !/^\s*(?:\/?\*|\/\/)/.test(line)),
    );
    expect(sentences.length).toBeGreaterThan(10);
    // For the phone and for a page on the web, which have no terminal.
    const elsewhere = ['Press Resume in Quail on your Mac.', 'Press Do it for this one.'];
    const told = sentences
      .filter((line) => !elsewhere.some((sentence) => line.includes(sentence)))
      .map((line) => line.replace('${permissionIn(app)}', 'System Settings, Privacy & Security, Automation'));
    for (const line of told) expect(inTerminal(line, 'quail assistant', 1), line).not.toMatch(ofThePage);
  });
});

describe('whether the owner has to read a card again', () => {
  it('is so once it would do something else, asks for another reason, or offers another standing yes', () => {
    const read = effect({ why: 'a', offer: 'b' });
    expect(isSameCard(read, { ...read, heed: 'c' })).toBe(true);
    for (const news of [{ digest: 'other' }, { why: 'x' }, { why: undefined }, { offer: 'x' }, { offer: undefined }])
      expect(isSameCard(read, { ...read, ...news }), JSON.stringify(news)).toBe(false);
  });
});
