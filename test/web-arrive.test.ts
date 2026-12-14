import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_HOLD_MS,
  ARRIVE_MS,
  afterPageLoad,
  type Cut,
  nextArrivals,
  nextCuts,
  pageDrawn,
  recentCuts,
  splitAtCuts,
} from '../web/src/arrive';
import { Markdown } from '../web/src/markdown';
import { ErrorLine, RisingBanner } from '../web/src/views/page';

/** The text a browser's textContent would read from static markup: the tags dropped, React's escapes undone. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');

const md = (text: string, cuts?: Cut[]) => renderToStaticMarkup(createElement(Markdown, { text, cuts }));

/** Answers as a model streams them, cut off at awkward places: bold, a fence, a list, a link, a table and code. */
const SAMPLES = [
  'Plain words, then **bold words** and *soft ones*, then `code` & <tags>.',
  'Before the fence:\n\n```ts\nconst a = 1;\nconst b = a + 1;\n```\n\nAfter it.',
  '- one\n- two **2**\n- three [a link](https://example.com/x)\n\n1. first\n2. second',
  '| Name | Size |\n| --- | --- |\n| a.ts | 12 |\n| b.ts | 3 |\n\nDone.',
  '# Heading\n\n> quoted *text*\n\n---\n\nA line  \nbreak and a [bad link](javascript:alert(1)).',
  'Half open **bold and a fence\n\n```\nunclosed code',
];

/** Answers with characters wider than one UTF-16 unit or one code point: astral emoji, joined families, flags. */
const WIDE = [
  'Smile \u{1F600}\u{1F600} and *lean \u{1F600}* then **\u{1F680} launch**.',
  'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467} at home, \u{1F44B}\u{1F3FD} waving.',
  'Flags \u{1F1EC}\u{1F1E7}\u{1F1EB}\u{1F1F7}, a heart \u2764\uFE0F and cafe\u0301.',
  '- \u{1D11E} clef\n- `\u{1F600}` in code\n\n```\n\u{1F468}\u200D\u{1F4BB} at work\n```',
];

/** The grapheme clusters of `text`: what the reader sees as one character each. */
const clusters = (text: string) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)];

/** Whether `piece` is whole clusters only: it would read the same drawn on its own as inside the text around it. */
function wholeClusters(piece: string, around: string, at: number): boolean {
  const starts = new Set(clusters(around).map((c) => c.index));
  starts.add(around.length);
  return starts.has(at) && starts.has(at + piece.length);
}

describe('cuts in a streaming answer', () => {
  it('splits a leaf at a cut and ages the new part', () => {
    expect(splitAtCuts('hello world', 0, [{ at: 6, t: 1000 }], 1050)).toEqual([
      { text: 'hello ' },
      { text: 'world', age: 50 },
    ]);
    // A leaf that starts after the cut is new from its first character.
    expect(splitAtCuts('world', 6, [{ at: 6, t: 1000 }], 1050)).toEqual([{ text: 'world', age: 50 }]);
    expect(splitAtCuts('later', 20, [{ at: 6, t: 1000 }], 1050)).toEqual([{ text: 'later', age: 50 }]);
    // A leaf that ends before the cut is old.
    expect(splitAtCuts('hello', 0, [{ at: 6, t: 1000 }], 1050)).toEqual([{ text: 'hello' }]);
  });

  it('ignores cuts older than ARRIVE_MS', () => {
    expect(splitAtCuts('hello world', 0, [{ at: 6, t: 1000 }], 1000 + ARRIVE_MS)).toEqual([{ text: 'hello world' }]);
    expect(
      recentCuts(
        [
          { at: 1, t: 1000 },
          { at: 2, t: 1100 },
        ],
        1000 + ARRIVE_MS,
      ),
    ).toEqual([{ at: 2, t: 1100 }]);
  });

  it('ages each piece by the newest cut at or before it, and keeps pieces of one age together', () => {
    const cuts = [
      { at: 3, t: 1000 },
      { at: 8, t: 1100 },
    ];
    expect(splitAtCuts('abcdefghij', 0, cuts, 1150)).toEqual([
      { text: 'abc' },
      { text: 'defgh', age: 150 },
      { text: 'ij', age: 50 },
    ]);
    // A re-parse that drew less (`**b` became bold `b`) leaves an older cut past a newer one: the newer one wins.
    expect(
      splitAtCuts(
        'abcdefghij',
        0,
        [
          { at: 6, t: 1000 },
          { at: 4, t: 1100 },
        ],
        1150,
      ),
    ).toEqual([{ text: 'abcd' }, { text: 'efghij', age: 50 }]);
  });

  it('never changes the text', () => {
    for (const text of [...SAMPLES, ...WIDE]) {
      const plain = textOf(md(text));
      const cuts = Array.from({ length: Math.ceil(text.length / 7) }, (_, i) => ({ at: i * 7, t: Date.now() }));
      expect(textOf(md(text, cuts)), text).toBe(plain);
      expect(md(text, cuts), text).toContain('class="arrive"');
    }
  });

  it('moves a cut inside a character back to its start, so no piece holds half of one', () => {
    const now = 1000;
    // A re-parse: "a *b" (4 long) becomes "a ", an em "b" and two faces, and the old length lands between the halves
    // of the first face. The whole face is new.
    const faces = '\u{1F600}\u{1F600}';
    expect(splitAtCuts(faces, 3, [{ at: 4, t: now }], now)).toEqual([{ text: faces, age: 0 }]);
    expect(md('a *b*\u{1F600}\u{1F600}', [{ at: 4, t: Date.now() }])).toMatch(
      /<em>b<\/em><span class="arrive" style="--arrive-age:-\d+ms">\u{1F600}\u{1F600}<\/span>/u,
    );

    // A family grows a member at a time: the joiner and the rest arrive after the man, and the family fades in whole.
    const family = 'Family \u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    expect(splitAtCuts(family, 0, [{ at: 'Family \u{1F468}'.length, t: now - 20 }], now)).toEqual([
      { text: 'Family ' },
      { text: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}', age: 20 },
    ]);

    // A wave gets its skin tone, and a flag its second letter, in the next delta.
    const wave = 'Hi \u{1F44B}\u{1F3FD}';
    expect(splitAtCuts(wave, 0, [{ at: 'Hi \u{1F44B}'.length, t: now }], now)).toEqual([
      { text: 'Hi ' },
      { text: '\u{1F44B}\u{1F3FD}', age: 0 },
    ]);
    const flag = 'From \u{1F1EC}\u{1F1E7}';
    expect(splitAtCuts(flag, 0, [{ at: 'From \u{1F1EC}'.length, t: now }], now)).toEqual([
      { text: 'From ' },
      { text: '\u{1F1EC}\u{1F1E7}', age: 0 },
    ]);

    // A cut between two characters stays where it is.
    expect(splitAtCuts(faces, 0, [{ at: 2, t: now }], now)).toEqual([
      { text: '\u{1F600}' },
      { text: '\u{1F600}', age: 0 },
    ]);
  });

  it('splits no character, wherever the cut falls', () => {
    const now = 1000;
    for (const text of WIDE) {
      for (let at = 0; at <= text.length; at++) {
        let offset = 0;
        for (const piece of splitAtCuts(text, 0, [{ at, t: now }], now)) {
          expect(wholeClusters(piece.text, text, offset), `${JSON.stringify(text)} cut at ${at}`).toBe(true);
          offset += piece.text.length;
        }
      }
    }
  });

  it('puts each cut at the offset the page measures, the length of the text drawn before it', () => {
    for (const text of SAMPLES) {
      const length = textOf(md(text)).length;
      const fenced = text.includes('```');
      for (let at = 0; at < length; at++) {
        const html = md(text, [{ at, t: Date.now() }]);
        const first = html.indexOf('<span class="arrive"');
        if (first === -1) continue;
        const before = textOf(html.slice(0, first)).length;
        // A cut inside a code block does not split its code, which stays one text node for its colours: the new
        // part starts after it.
        if (fenced) expect(before, `${text} at ${at}`).toBeGreaterThanOrEqual(at);
        else expect(before, `${text} at ${at}`).toBe(at);
      }
    }
    const html = md('Some **bold** words.', [{ at: 9, t: Date.now() }]);
    expect(textOf(html.slice(0, html.indexOf('<span class="arrive"')))).toBe('Some bold');
  });

  it('sets the age through the style property, never through markup', () => {
    const html = md('Some words.', [{ at: 5, t: Date.now() - 40 }]);
    expect(html).toMatch(/<span class="arrive" style="--arrive-age:-\d+ms">words\.<\/span>/);
    // Hostile text in a new piece is still text.
    const hostile = md('Hi <img src=x onerror=alert(1)>', [{ at: 3, t: Date.now() }]);
    expect(hostile).not.toMatch(/<img/);
    expect(hostile).toContain('&lt;img');
  });

  it('raises a code block that arrives with a cut, and not one that was already there', () => {
    const text = 'Here:\n\n```ts\nconst a = 1;\n```';
    // The code starts after "Here:" (5) and its language label "ts" (2).
    expect(md(text, [{ at: 5, t: Date.now() }])).toContain('class="code-block rise-code"');
    expect(md(text, [{ at: 9, t: Date.now() }])).not.toContain('rise-code');
    expect(md(text, [])).not.toContain('rise-code');
    expect(md(text)).not.toContain('rise-code');
  });
});

describe('the cuts a streaming answer keeps', () => {
  it('takes the text there when a watch starts as old, and cuts where it grows', () => {
    let s = nextCuts(undefined, { watch: 'a:1', text: 'Hello', drawn: undefined }, 1000);
    expect(s.cuts).toEqual([]);
    s = nextCuts(s, { watch: 'a:1', text: 'Hello there', drawn: 5 }, 1030);
    expect(s.cuts).toEqual([{ at: 5, t: 1030 }]);
    // A render with no new text adds nothing.
    s = nextCuts(s, { watch: 'a:1', text: 'Hello there', drawn: 11 }, 1060);
    expect(s.cuts).toEqual([{ at: 5, t: 1030 }]);
  });

  it('fades the first words of an answer that arrived live, and only when it is first drawn', () => {
    expect(nextCuts(undefined, { watch: 'a:1', text: 'Hello', drawn: undefined, fresh: true }, 1000).cuts).toEqual([
      { at: 0, t: 1000 },
    ]);
    // Drawn first before the page watched, it was there when the watch began.
    const before = nextCuts(undefined, { watch: undefined, text: 'Hello', drawn: undefined, fresh: true }, 1000);
    expect(nextCuts(before, { watch: 'a:1', text: 'Hello', drawn: 5, fresh: true }, 1010).cuts).toEqual([]);
  });

  it('starts over with no cuts when the watch changes, and keeps none without one', () => {
    let s = nextCuts(undefined, { watch: 'a:1', text: 'Hello', drawn: undefined }, 1000);
    s = nextCuts(s, { watch: 'a:1', text: 'Hello there', drawn: 5 }, 1030);
    expect(nextCuts(s, { watch: 'b:1', text: 'Hello there, you', drawn: 11 }, 1040).cuts).toEqual([]);
    expect(nextCuts(s, { watch: undefined, text: 'Hello there, you', drawn: 11 }, 1040).cuts).toEqual([]);
    // Watching again after a gap takes what arrived in the gap as old.
    const gap = nextCuts(s, { watch: undefined, text: 'Hello there, you', drawn: 11 }, 1040);
    expect(nextCuts(gap, { watch: 'a:2', text: 'Hello there, you', drawn: 16 }, 1050).cuts).toEqual([]);
  });

  it('drops cuts as they age, so a long answer keeps a handful however many deltas it has', () => {
    let s = nextCuts(undefined, { watch: 'a:1', text: '', drawn: 0 }, 0);
    let text = '';
    let most = 0;
    for (let i = 1; i <= 5000; i++) {
      const drawn = text.length;
      text += 'word ';
      s = nextCuts(s, { watch: 'a:1', text, drawn }, i * 10);
      most = Math.max(most, s.cuts.length);
    }
    expect(most).toBeLessThanOrEqual(ARRIVE_MS / 10);
    expect(s.cuts.every((c) => 50_000 - c.t < ARRIVE_MS)).toBe(true);
  });
});

describe('the blocks that arrive live', () => {
  const see = (prev: ReturnType<typeof nextArrivals> | undefined, ids: string[], caughtUp = true, session = 's') =>
    nextArrivals(prev, { session, caughtUp, ids }, 1000);

  it('moves nothing that was there at the first render', () => {
    const first = see(undefined, ['a', 'b']);
    expect([...first.arrived.keys()]).toEqual([]);
    expect([...see(first, ['a', 'b', 'c']).arrived.keys()]).toEqual(['c']);
  });

  it('moves nothing that arrives before the conversation has caught up, and counts it as there at the catch-up', () => {
    let s = see(undefined, [], false);
    s = see(s, ['a'], false);
    s = see(s, ['a', 'b'], false);
    expect(s.arrived.size).toBe(0);
    // The fence comes back with a third block already folded: it too counts as there at the first render.
    s = see(s, ['a', 'b', 'c'], true);
    expect(s.arrived.size).toBe(0);
    s = see(s, ['a', 'b', 'c', 'd'], true);
    expect([...s.arrived.keys()]).toEqual(['d']);
  });

  it('starts over in another conversation, whose blocks may share ids with this one', () => {
    let s = see(undefined, ['t1:1']);
    s = see(s, ['t1:1', 't1:2']);
    const other = see(s, ['t1:1', 't1:2', 't1:3'], true, 'other');
    expect(other.arrived.size).toBe(0);
  });

  it('moves nothing of a rebuild: a reset makes the page not caught up until its fence returns', () => {
    let s = see(undefined, ['t1:1', 't1:2']);
    s = see(s, [], false);
    s = see(s, ['saved-1:4', 'saved-1:5'], false);
    s = see(s, ['saved-1:4', 'saved-1:5'], true);
    expect(s.arrived.size).toBe(0);
  });

  it('lets an arrival go once its move is long over, so a row drawn again later does not move again', () => {
    let s = see(undefined, ['a']);
    s = nextArrivals(s, { session: 's', caughtUp: true, ids: ['a', 'b'] }, 1000);
    expect(s.arrived.has('b')).toBe(true);
    s = nextArrivals(s, { session: 's', caughtUp: true, ids: ['a', 'b'] }, 1000 + ARRIVAL_HOLD_MS);
    expect(s.arrived.has('b')).toBe(false);
    s = nextArrivals(s, { session: 's', caughtUp: true, ids: ['a', 'b'] }, 2000 + ARRIVAL_HOLD_MS);
    expect(s.arrived.has('b')).toBe(false);
  });

  it('names each live watch, so the cuts of an answer start over when the page catches up again', () => {
    let s = see(undefined, ['a']);
    const first = s.watch;
    s = see(s, ['a'], false);
    s = see(s, ['a'], true);
    expect(s.watch).not.toBe(first);
    const again = s.watch;
    expect(see(s, ['a', 'b']).watch).toBe(again);
  });
});

describe('a notice shown after the page has drawn', () => {
  it('rises into place, and one shown with the page does not', () => {
    const banner = () => renderToStaticMarkup(createElement(RisingBanner, { status: 'info', title: 'Offline' }));
    expect(afterPageLoad()).toBe(false);
    expect(banner()).not.toContain('rise-notice');
    expect(renderToStaticMarkup(createElement(ErrorLine, { text: 'Refused' }))).not.toContain('rise-notice');
    pageDrawn();
    expect(banner()).toContain('rise-notice');
    expect(renderToStaticMarkup(createElement(ErrorLine, { text: 'Refused' }))).toContain('rise-notice');
  });
});
