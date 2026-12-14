import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import {
  blankIn,
  type Draft,
  filledImages,
  filledText,
  receiveDraft,
  setDraft,
  subscribeDraft,
  suggest,
  takeDraft,
} from '../web/src/draft';
import { Composer } from '../web/src/views/Composer';

const connection = { request: () => new Promise(() => {}) } as unknown as Connection;

const composer = (props: { busy?: boolean; queue?: string[] } = {}) =>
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
    expect(filledImages(['a'], { text: 'hi', images: ['b'], send: false })).toEqual(['a', 'b']);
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

  /** Receives the waiting draft for `sessionId`, writing down what the composer was asked to do with it. */
  const receive = (sessionId: string | undefined, log: string[]) =>
    receiveDraft(sessionId, {
      fill: (d: Draft) => log.push(`fill ${d.text} ${d.images.join(',')}`),
      send: (d: Draft) => log.push(`send ${d.text} ${d.images.join(',')}`),
    });

  it('sends a draft marked to send exactly once, with its images, however often the composer looks', () => {
    takeDraft('s1');
    setDraft('fix the test', 's1', { send: true, images: ['aGk='] });
    const log: string[] = [];
    // Mounting, an effect run again (React's StrictMode runs each twice), and a later draft arriving all call it.
    receive('s1', log);
    receive('s1', log);
    receive('s1', log);
    expect(log).toEqual(['send fix the test aGk=']);
  });

  it("leaves a draft marked to send to its own conversation's composer, and fills the box with one that is not", () => {
    takeDraft();
    setDraft('fix the test', 's1', { send: true });
    const log: string[] = [];
    receive(undefined, log);
    receive('s2', log);
    expect(log).toEqual([]);
    receive('s1', log);
    setDraft('find the failing test here and fix it');
    receive('s2', log);
    expect(log).toEqual(['send fix the test ', 'fill find the failing test here and fix it ']);
  });
});

describe('the composer markup', () => {
  it('is a labelled box with both placeholders, an image button, a Send button and no markup of the old look', () => {
    const html = composer();
    // A label element, hidden but read out, so the box passes the same label check as every other field.
    const id = /<textarea[^>]*\sid="([^"]+)"/.exec(html)?.[1];
    expect(id).toBeTruthy();
    expect(html).toContain(`<label for="${id}" class="sr-only">Message</label>`);
    expect(html).toContain('placeholder="Message Quail, / for commands, @ for files"');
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
    expect(html).toContain('placeholder="Message Quail, / for commands"');
    expect(html).toContain('Mode and Project');
    expect(html).toMatch(/aria-label="Send/);
    expect(html).not.toContain('Queued, sends when quail is done');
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
    const label = /<p id="([^"]+)" class="queued-label">Queued, sends when quail is done<\/p>/.exec(html);
    expect(label, html).not.toBeNull();
    expect(html).toContain(`<ul class="queued-list" aria-labelledby="${label?.[1]}">`);
    for (const text of ['first', 'second']) {
      expect(html).toMatch(new RegExp(`<button type="button" class="queued-edit pix-s"[^>]*>${text}</button>`));
    }
    expect(
      html.match(/<button [^>]*class="[^"]*\bqueued-remove\b[^"]*"[^>]*aria-label="Remove from the queue"/g),
    ).toHaveLength(2);
    expect(html).toContain('Edit it in the box');
    // Above the box, as the queue runs: first to go at the top.
    expect(html.indexOf('first')).toBeLessThan(html.indexOf('second'));
    expect(html.indexOf('queued-list')).toBeLessThan(html.indexOf('<textarea'));
  });

  it('shows no queue when nothing waits', () => {
    expect(composer({ queue: [] })).not.toContain('queued');
  });
});

describe('the highlighted menu row', () => {
  it("is marked by quail in Covey's selected fill, not with the selected state Astryx paints in the accent", () => {
    const root = join(__dirname, '..', 'web', 'src');
    expect(readFileSync(join(root, 'views', 'Composer.tsx'), 'utf8')).not.toContain('isSelected');
    const css = readFileSync(join(root, 'app.css'), 'utf8');
    const rule = /\.menu-selected\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    // The bar a list's highlight moves, as Covey's mockup draws the model picker's: the sel colour.
    expect(rule).toContain('background-color: var(--color-overlay-pressed)');
    // --color-tint-hover is pure black or white, meant only to be mixed in at a few percent.
    expect(rule).not.toContain('tint-hover');
    expect(rule).not.toContain('accent');
  });

  it('scrolls inside a capped menu, so the first rows are never above the top of the page', () => {
    const css = readFileSync(join(__dirname, '..', 'web', 'src', 'app.css'), 'utf8');
    const rule = /\n\.menu\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/max-height:\s*calc\(var\(--spacing-8\) \* \d+\)/);
    expect(rule).toContain('overflow-y: auto');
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

describe("the composer's drafts", () => {
  it('takes only the drafts meant for its own conversation, and sends one that is marked to send', () => {
    // A static render runs no effects, so the wiring is read here; the behaviour is tested on receiveDraft above.
    const source = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'Composer.tsx'), 'utf8');
    expect(source).toMatch(/receiveDraft\(sessionId, \{/);
    expect(source).not.toMatch(/takeDraft\(/);
    expect(source).toMatch(
      /send: \(draft\) => \{[^}]*queueMicrotask\(\(\) => void deliver\(draft\.text, draft\.images/,
    );
  });
});
