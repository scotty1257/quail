import { describe, expect, it } from 'vitest';
import { titleFromText } from '../src/agent/revise';
import { firstCharacters, sessionTitle, visibleText } from '../src/interaction/text';

const TECHNOLOGIST = '👩\u200D💻';
const FAMILY = '👨\u200D👩\u200D👧';
const PRIDE = '🏳\uFE0F\u200D🌈';
const DARKER_TECHNOLOGIST = '👩🏽\u200D💻';
const ENGLAND = '🏴\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
const I_WANT = 'می\u200Cخواهم';
/** Sinhala "Sri", which the joiner after the virama writes as one letter. */
const SRI = 'ශ්\u200Dරී';

describe('visibleText', () => {
  it.each([TECHNOLOGIST, FAMILY, PRIDE, DARKER_TECHNOLOGIST, ENGLAND, I_WANT, SRI])('keeps %s whole', (word) => {
    expect(visibleText(word)).toBe(word);
    expect(visibleText(`${word}\u202E and ${word}`)).toBe(`${word}  and ${word}`);
  });

  it('puts one space for a run of control characters, line breaks, direction marks and zero-width marks', () => {
    expect(visibleText('Trip\r\nplan')).toBe('Trip plan');
    expect(visibleText('a\u001b\u0007b\u2028c')).toBe('a b c');
    expect(visibleText('Plan\u202Egnp.txt\u200Bx\u2066y\uFEFFz')).toBe('Plan gnp.txt x y z');
  });

  it('takes out a joiner that joins nothing', () => {
    expect(visibleText('a \u200Db\u200C')).toBe('a  b ');
    expect(visibleText('💻\u200D')).toBe('💻 ');
    expect(visibleText('a\u200D\u200Db')).toBe('a b');
    expect(visibleText('\u200D💻')).toBe(' 💻');
  });

  it('takes out tag characters that are not a flag, which can hide text', () => {
    expect(visibleText('hi\u{E0068}\u{E0069}\u{E007F}')).toBe('hi ');
    expect(visibleText('🏴\u{E0067}\u{E0062}')).toBe('🏴 ');
    expect(visibleText(`🏴${'\u{E0061}'.repeat(7)}\u{E007F}`)).toBe('🏴 ');
  });

  it('puts what it is told to in their place', () => {
    expect(visibleText(`${TECHNOLOGIST}\u202E.md`, '')).toBe(`${TECHNOLOGIST}.md`);
  });
});

describe('firstCharacters', () => {
  it('counts an emoji made of several as one, and never cuts it', () => {
    expect(firstCharacters(FAMILY.repeat(3), 2)).toBe(FAMILY.repeat(2));
    expect(firstCharacters('abc', 5)).toBe('abc');
  });
});

describe('sessionTitle, for /rename and the pages', () => {
  it('keeps joined emoji and Persian spelling', () => {
    expect(sessionTitle(` ${TECHNOLOGIST} setup `)).toBe(`${TECHNOLOGIST} setup`);
    expect(sessionTitle(I_WANT)).toBe(I_WANT);
  });

  it('is empty when nothing in it can be seen', () => {
    expect(sessionTitle(' \n\u200B\u202E\u00AD\u200D ')).toBe('');
  });
});

describe('titleFromText, for automatic titles', () => {
  it('keeps joined emoji and takes out direction marks', () => {
    expect(titleFromText(`${TECHNOLOGIST}  setup\nfor \u202Eme`)).toBe(`${TECHNOLOGIST} setup for me`);
  });

  it('cuts at 70 characters without breaking one', () => {
    expect(titleFromText(`${'x'.repeat(69)}${FAMILY} and more`)).toBe(`${'x'.repeat(69)}${FAMILY}`);
  });

  it('is nothing when the message has nothing to see', () => {
    expect(titleFromText('\u200B\u202E')).toBeNull();
  });
});
