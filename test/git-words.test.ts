import { describe, expect, it } from 'vitest';
import { hasAllWords, linesTakenOut, tookOneOf } from '../src/git/words';

const NOTE = 'Call the plumber on Monday\nOrder seeds for spring\n';
const README = '# Shop\n\nInstall it with npm, then open the app.\n';

describe('whether a text has all the words of another', () => {
  it.each([
    ['the same text', 'mine'],
    ['more after it', 'mine, edited'],
    ['another order', 'edited: mine'],
  ])('yes, with %s', (_what, now) => {
    expect(hasAllWords('mine\n', now)).toBe(true);
  });

  it('no, when one is missing', () => {
    expect(hasAllWords('OWNER one\n', 'H\nOWNER two\n')).toBe(false);
  });

  it('no, when it only has each of them somewhere', () => {
    expect(hasAllWords('fix the build\n', 'When the build fails, fix a path first.\n')).toBe(false);
  });

  it('no, for a text without a word', () => {
    expect(hasAllWords('---\n', '--- a line')).toBe(false);
  });
});

describe('whether a change put the words of another file into this one', () => {
  const took = (text: string, before: string, now: string) => tookOneOf([text])(before, now);

  it.each([
    ['added at the end', README + NOTE],
    ['as a list', `${README}- Call the plumber on Monday\n- Order seeds for spring\n`],
    ['with a word replaced', README + NOTE.replace('Monday', 'Friday')],
    ['in place of all it had', NOTE],
  ])('yes, %s', (_how, now) => {
    expect(took(NOTE, README, now)).toBe(true);
  });

  it.each([
    ['nothing changed', README],
    ['the change is about something else', `${README}Then call npm test on the build.\n`],
    ['the words are there, but each in another place', `${README}Monday: seeds. The spring order. Plumber on call.\n`],
    ['the file went empty', ''],
  ])('no, when %s', (_what, now) => {
    expect(took(NOTE, README, now)).toBe(false);
  });

  it('no, when the file had the words before', () => {
    expect(took(NOTE, README + NOTE, `${NOTE}${README}more\n`)).toBe(false);
  });

  it('knows settings as well as a sentence', () => {
    const settings = (host: string) => `{"apiKey":"k-1234","url":"https://${host}.example"}`;
    expect(took(settings('a'), '{}', settings('b'))).toBe(true);
    expect(took('KEY=secret42\n', 'PORT=80\n', 'PORT=80\nKEY=secret42\n')).toBe(true);
    expect(took('secret42\n', 'PORT=80\n', 'PORT=80\nKEY=secret42\n')).toBe(true);
  });

  it('no, for two reports that differ in their numbers', () => {
    const report = (passed: number, ms: number) => `{"passed": ${passed}, "failed": 0, "ms": ${ms}}`;
    expect(took(report(120, 311), '', report(121, 298))).toBe(false);
  });

  it.each(['x\n', 'yes\n', '{}\n---\n', ''])('no, for a text that says next to nothing: %j', (text) => {
    expect(took(text, '', `export const x = 1 // yes {} ---\n${text}`)).toBe(false);
  });

  it('finds the one of several', () => {
    const test = tookOneOf(['Paint the garden fence\n', NOTE]);
    expect(test(README, README + NOTE)).toBe(true);
    expect(test(README + NOTE, README + NOTE)).toBe(false);
  });
});

describe('the lines that were taken out of a text', () => {
  const list = '- [ ] call the plumber\n- [ ] order seeds\nmilk\n';

  it('are those that went, but for a line of one word', () => {
    expect(linesTakenOut(list, '- [ ] call the plumber\n')).toEqual(['order seeds']);
  });

  it('also when the note got a heading or a word about it', () => {
    expect(linesTakenOut(list, '# To do\n- [ ] call the plumber\nmilk\nmoved one to the README\n')).toEqual([
      'order seeds',
    ]);
  });

  it.each([
    ['nothing went', `${list}\n`],
    ['only their order or marks changed', '* order seeds\n* milk\n* call the plumber\n'],
    ['a line is new', '- [ ] call the plumber\n- [ ] order bulbs\nmilk\n'],
  ])('are none when %s', (_what, now) => {
    expect(linesTakenOut(list, now)).toEqual([]);
  });
});
