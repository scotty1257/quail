import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Connection } from '../web/src/connection';
import { setDraft, subscribeDraft, takeDraft } from '../web/src/draft';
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
    expect(takeDraft()).toBe('hello');
    expect(takeDraft()).toBeUndefined();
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
    expect(takeDraft('s1')).toBe('the first message');
    expect(takeDraft('s1')).toBeUndefined();
    // A draft meant for no conversation in particular goes to whichever composer takes it first.
    setDraft('a suggestion');
    expect(takeDraft('s2')).toBe('a suggestion');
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
    expect(html).not.toContain('Waiting to send');
  });

  it('lists the messages waiting to send', () => {
    const html = composer({ queue: ['first', 'second'] });
    expect(html).toContain('aria-label="Waiting to send"');
    expect(html).toContain('first');
    expect(html).toContain('second');
  });
});

describe('the highlighted menu row', () => {
  it('is marked by quail with a neutral tint, not with the selected state Astryx paints purple', () => {
    const root = join(__dirname, '..', 'web', 'src');
    expect(readFileSync(join(root, 'views', 'Composer.tsx'), 'utf8')).not.toContain('isSelected');
    const css = readFileSync(join(root, 'app.css'), 'utf8');
    const rule = /\.menu-selected\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toContain('background-color: var(--color-overlay-hover)');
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

describe('the suggestion menu', () => {
  it('holds focus in the message box while a row is pressed, so a phone keeps its keyboard up', () => {
    const source = readFileSync(join(__dirname, '..', 'web', 'src', 'views', 'Composer.tsx'), 'utf8');
    // A menu only renders after the engine answers, which a static render cannot reach, so the wiring is read here.
    expect(source).toMatch(/<Card[^>]*className="menu"[^>]*onMouseDown=\{holdFocus\}/);
  });
});
