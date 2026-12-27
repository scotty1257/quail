import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import {
  blankIn,
  type Draft,
  filledImages,
  filledText,
  setDraft,
  subscribeDraft,
  suggest,
  takeDraft,
} from '../web/src/draft';
import { Composer } from '../web/src/views/Composer';

const connection = { request: () => new Promise(() => {}) } as unknown as Connection;

const composer = (
  props: { busy?: boolean; turnRuns?: boolean; queue?: string[]; queueForOwner?: number[]; queueNext?: number } = {},
) =>
  renderToStaticMarkup(
    createElement(Composer, { connection, sessionId: 's', busy: false, queue: [], onError: () => {}, ...props }),
  );

describe('the draft store', () => {
  it('hands a draft over once', () => {
    takeDraft();
    setDraft('hello');
    expect(takeDraft()).toEqual({ text: 'hello', images: [], send: false });
    expect(takeDraft()).toBeUndefined();
  });

  it("adds a draft's images to the ones in the box, or puts them in place of those when it replaces the box", () => {
    takeDraft();
    setDraft('back', 's1', { images: ['b'], replace: true });
    const replacing = takeDraft('s1');
    expect(replacing).toEqual({ text: 'back', images: ['b'], send: false, replace: true });
    expect(filledImages(['a'], replacing as Draft)).toEqual(['b']);
    expect(filledImages(['a'], { images: ['b'] })).toEqual(['a', 'b']);
  });

  it('leaves a suggestion unsent, with its … marked as the words to fill in, selected once it shows', () => {
    takeDraft();
    suggest('search the web for … and cite what you find');
    const draft = takeDraft() as Draft;
    expect(draft).toEqual({
      text: 'search the web for … and cite what you find',
      images: [],
      send: false,
      suggested: true,
    });
    expect(blankIn(filledText('an old line', draft), draft)).toEqual({ start: 19, end: 20 });
  });

  it("finds the blank in the suggestion's own words, never in what the box already held", () => {
    const draft = { text: 'explain how … works in this repo', append: true };
    const box = filledText('wait… first this', draft);
    const at = blankIn(box, draft);
    expect(at && box.slice(at.start, at.end)).toBe('…');
    expect(at?.start).toBe('wait… first this\n\nexplain how '.length);
    expect(blankIn('what did we work on last week?', { text: 'what did we work on last week?' })).toBeUndefined();
  });

  it('tells subscribers until they unsubscribe', () => {
    let told = 0;
    const stop = subscribeDraft(() => told++);
    setDraft('a');
    expect(told).toBe(1);
    stop();
    setDraft('b');
    expect(told).toBe(1);
    takeDraft();
  });

  it("keeps a draft meant for one conversation for that conversation's composer", () => {
    takeDraft();
    setDraft('the first message', 's1');
    // Home's composer has no conversation, and another conversation's is not the one it is for.
    expect(takeDraft()).toBeUndefined();
    expect(takeDraft('s2')).toBeUndefined();
    expect(takeDraft('s1')?.text).toBe('the first message');
    expect(takeDraft('s1')).toBeUndefined();
    // A draft meant for no conversation in particular goes to whichever composer takes it first.
    setDraft('a suggestion');
    expect(takeDraft('s2')?.text).toBe('a suggestion');
  });
});

describe('the composer markup', () => {
  it('is a labelled box with both placeholders, an image button, a Send button and no markup of the old look', () => {
    const html = composer();
    // A label element, hidden but read out, so the box passes the same label check as every other field.
    const id = /<textarea[^>]*\sid="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain(`<label for="${id}" class="sr-only">Message</label>`);
    expect(html).toContain('placeholder="Message Quail"');
    expect(html).toContain('aria-label="Attach an image"');
    expect(html).toMatch(/aria-label="Send/);
    expect(html).not.toContain('prompt-glyph');
    expect(html).not.toContain('composer-hints');
    expect(html).not.toContain('block-cursor');
    expect(badNesting(html)).toEqual([]);
  });

  it('sets no inline style of quail’s own (Astryx sets custom properties on its own elements)', () => {
    const styled = composer().match(/<[^>]*\sstyle=[^>]*>/g) ?? [];
    expect(styled.filter((tag) => !/class="astryx-/.test(tag))).toEqual([]);
  });

  it('swaps Send for Stop while busy, and carries no state attribute that no rule reads', () => {
    const idle = composer();
    expect(idle).toMatch(/aria-label="Send/);
    const busy = composer({ busy: true });
    expect(busy).toContain('placeholder="Quail is working. Type to queue a message"');
    expect(busy).toMatch(/aria-label="Stop/);
    for (const out of [idle, busy]) expect(out).not.toMatch(/data-busy|data-waiting/);
  });

  it('runs before a conversation exists: no @ for files, and the footer the page gives', () => {
    const html = renderToStaticMarkup(
      createElement(Composer, {
        connection,
        onSend: async () => {},
        onError: () => {},
        footer: createElement('span', { className: 'pickers' }, 'Mode and Project'),
      }),
    );
    expect(html).toContain('placeholder="Message Quail"');
    expect(html).toContain('Mode and Project');
    expect(html).toMatch(/aria-label="Send/);
    expect(html).not.toContain('Queued, sends when Quail is done');
  });

  it('holds while a conversation opens: the box is read-only, and send and attach are off', () => {
    const held = renderToStaticMarkup(
      createElement(Composer, { connection, onSend: async () => {}, onError: () => {}, held: true }),
    );
    expect(held).toMatch(/<textarea[^>]*\sreadonly=""/i);
    expect(held).toContain('placeholder="Opening the conversation…"');
    expect(held).toMatch(
      /<button[^>]*aria-label="Attach an image"[^>]*aria-disabled="true"|<button[^>]*aria-disabled="true"[^>]*aria-label="Attach an image"/,
    );
    const free = renderToStaticMarkup(
      createElement(Composer, { connection, onSend: async () => {}, onError: () => {} }),
    );
    expect(free).not.toMatch(/<textarea[^>]*\sreadonly/i);
  });

  it('lists the messages waiting to send under a small label, each to press to edit, with a ✕ to remove it', () => {
    const html = composer({ queue: ['first', 'second'] });
    const label = /<p id="([^"]+)" class="queued-label">Queued, sends when Quail is done<\/p>/.exec(html);
    expect(label, html).not.toBeNull();
    expect(html).toContain(`<ul class="queued-list" aria-labelledby="${label?.[1]}">`);
    for (const text of ['first', 'second']) {
      expect(html).toMatch(new RegExp(`<button type="button" class="queued-edit"[^>]*>${text}</button>`));
    }
    expect(
      [
        ...html.matchAll(
          /<button [^>]*class="[^"]*\bqueued-remove\b[^"]*"[^>]*aria-label="Remove from the queue: ([^"]+)"/g,
        ),
      ].map(([, of]) => of),
    ).toEqual(['first', 'second']);
    expect(html).toContain('Edit it in the box');
    // Above the box, as the queue runs: first to go at the top.
    expect(html.indexOf('first')).toBeLessThan(html.indexOf('second'));
    expect(html.indexOf('queued-list')).toBeLessThan(html.indexOf('<textarea'));
  });

  /** Each list of waiting messages in the page: its label and its messages, with the button that sends each. */
  const lists = (html: string, { withButtons = false } = {}) =>
    [
      ...html.matchAll(
        /<p id="([^"]+)" class="queued-label">([^<]+)<\/p><ul class="queued-list" aria-labelledby="\1">(.*?)<\/ul>/g,
      ),
    ].map(([, , label, rows]) => [
      label,
      rows
        .split('</li>')
        .slice(0, -1)
        .map((row) => {
          const text = /class="queued-edit"[^>]*>([^<]+)</.exec(row)?.[1];
          // The words on the button, and the name a screen reader has for it, which starts with them.
          const shown = />(Send[^<]*)</.exec(row)?.[1];
          const named = /aria-label="(Send[^"]*)"/.exec(row)?.[1];
          expect(named).toBe(shown && `${shown}: ${text}`);
          return withButtons ? [text, shown] : text;
        }),
    ]);

  it('lists those only the owner sends apart while quail works, and with the rest once it has stopped', () => {
    const queue = ['old one', 'new one', 'old two'];
    expect(lists(composer({ busy: true, queue, queueForOwner: [0, 2] }))).toEqual([
      ['Queued, sends when Quail is done', ['new one']],
      ['Not sent: press Send once Quail is done.', ['old one', 'old two']],
    ]);
    expect(lists(composer({ busy: true, queue: ['old one'], queueForOwner: [0] }))).toEqual([
      ['Not sent: press Send once Quail is done.', ['old one']],
    ]);
  });

  it('offers to send each into the running turn, those only the owner sends too', () => {
    const html = composer({ busy: true, turnRuns: true, queue: ['old one', 'new one'], queueForOwner: [0] });
    expect(lists(html, { withButtons: true })).toEqual([
      ['Queued, sends when Quail is done', [['new one', 'Send now']]],
      ['Not sent until you press Send now.', [['old one', 'Send now']]],
    ]);
  });

  it('shows the one that goes in first, and that it does so after this step', () => {
    const html = composer({ busy: true, turnRuns: true, queue: ['one', 'two', 'three'], queueNext: 1 });
    expect(lists(html, { withButtons: true })).toEqual([
      ['Goes in after this step', [['two', undefined]]],
      [
        'Queued, sends when Quail is done',
        [
          ['one', 'Send now'],
          ['three', 'Send now'],
        ],
      ],
    ]);
    // It can still be taken back.
    expect(html.match(/aria-label="Remove from the queue: /g)).toHaveLength(3);
  });

  it('names each button by the first words of its message, and tells two alike apart', () => {
    const long = `Use tabs in every file ${'that you have written so far '.repeat(6)}`;
    const html = composer({ busy: true, turnRuns: true, queue: [long, 'go on', 'go on'], queueNext: 1 });
    const names = [...html.matchAll(/aria-label="((?:Send now|Remove from the queue): [^"]+)"/g)].map(([, n]) => n);
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
    expect(names).toContain('Remove from the queue: go on, 1 of 2');
    expect(names).toContain('Send now: go on, 2 of 2');
    const cut = names.find((n) => n.startsWith('Send now: Use tabs in every file')) ?? '';
    expect(cut).toMatch(/…$/);
    expect(cut.length).toBeLessThan(100);
  });

  it('offers no such thing while a command holds the conversation, which has no step to go in at', () => {
    const html = composer({ busy: true, queue: ['one'] });
    expect(lists(html, { withButtons: true })).toEqual([['Queued, sends when Quail is done', [['one', undefined]]]]);
  });

  it('shows no queue when nothing waits', () => {
    expect(composer({ queue: [] })).not.toContain('queued');
  });
});

/** Block elements found inside an inline or paragraph one: the nesting browsers reject. */
function badNesting(markup: string): string[] {
  const inline = new Set(['p', 'span', 'label', 'a', 'button']);
  const block = new Set(['form', 'ol', 'ul', 'div', 'section', 'h2', 'h3', 'textarea']);
  const stack: string[] = [];
  const bad: string[] = [];
  for (const m of markup.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*?(\/?)>/g)) {
    const [, close, tag, selfClose] = m;
    if (['input', 'br', 'img', 'hr', 'svg', 'path', 'rect', 'circle'].includes(tag) || selfClose) continue;
    if (close) {
      stack.length = Math.max(0, stack.lastIndexOf(tag));
      continue;
    }
    const parent = stack.find((t) => inline.has(t));
    if (parent && block.has(tag)) bad.push(`<${tag}> in <${parent}>`);
    stack.push(tag);
  }
  return bad;
}
