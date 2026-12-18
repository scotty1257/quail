import { describe, expect, it } from 'vitest';
import { MAX_OUTLINE_CHARS } from '../src/mockup/limits';
import { MAX_OUTLINE_LINES, type OutlineSource, outlineOf } from '../web/src/mockup/outline';

/** An element built by hand: a tag, attributes, children (strings are text), and how far right it reaches. */
function el(
  tag: string,
  attrs: Record<string, string> = {},
  children: (OutlineSource | string)[] = [],
  right = 100,
): OutlineSource {
  const kids = children.filter((c): c is OutlineSource => typeof c !== 'string');
  const own = children.map((c) => (typeof c === 'string' ? c : (c.textContent ?? ''))).join('');
  return {
    tagName: tag.toUpperCase(),
    getAttribute: (name) => attrs[name] ?? null,
    textContent: own,
    children: kids,
    getBoundingClientRect: () => ({ width: right, right }),
  };
}

const page = { width: 1280, height: 975 };

describe('outlineOf', () => {
  it('outlineOf lists headings, buttons, links, labelled inputs and images by nesting', () => {
    const body = el('body', {}, [
      el('header', {}, [
        el('h1', {}, ['Acme']),
        el('nav', { 'aria-label': 'Main' }, [el('a', { href: '#' }, ['Home'])]),
      ]),
      el('main', {}, [
        el('h2', {}, ['  Settings  ']),
        el('div', {}, [
          el('form', {}, [
            el('label', { for: 'email' }, ['Email']),
            el('input', { id: 'email', type: 'email' }),
            el('label', {}, ['Name ', el('input', {})]),
            el('input', { type: 'search', placeholder: 'Find' }),
            el('input', { type: 'password', 'aria-label': 'Password' }),
            el('input', { type: 'hidden', name: 'csrf' }),
            el('select', { 'aria-label': 'Country' }, [el('option', {}, ['UK'])]),
            el('textarea', {}),
            el('button', {}, ['Sign ', el('span', {}, ['in'])]),
            el('input', { type: 'submit', value: 'Go' }),
          ]),
        ]),
        el('img', { alt: 'Logo' }),
        el('img', {}),
        el('div', { role: 'button', 'aria-label': 'Close' }),
        el('script', {}, ['var x = "<button>"']),
        el('div', { hidden: '' }, [el('button', {}, ['Hidden'])]),
      ]),
    ]);
    expect(outlineOf(body, page)).toBe(
      [
        'Page 1280 × 975 px',
        'header',
        '  heading 1 "Acme"',
        '  nav "Main"',
        '    link "Home"',
        'main',
        '  heading 2 "Settings"',
        '  form',
        '    input email "Email"',
        '    input text "Name"',
        '    input search "Find"',
        '    input password "Password"',
        '    select "Country"',
        '    textarea (no label)',
        '    button "Sign in"',
        '    button "Go"',
        '  image "Logo"',
        '  image (no alt)',
        '  button "Close"',
      ].join('\n'),
    );
  });

  it('outlineOf flags an element wider than the page, with by how much', () => {
    const body = el('body', {}, [
      el('div', {}, [el('table', {}, [el('button', {}, ['Wide'], 1420)], 1420)], 1420),
      el('button', {}, ['Fits'], 1280),
    ]);
    expect(outlineOf(body, page)).toBe(
      [
        'Page 1280 × 975 px',
        'div (overflows the width by 140 px)',
        '  button "Wide" (overflows the width by 140 px)',
        'button "Fits"',
      ].join('\n'),
    );
  });

  it('outlineOf stops after 80 lines and says how many more', () => {
    const body = el(
      'body',
      {},
      Array.from({ length: MAX_OUTLINE_LINES + 12 }, (_, i) => el('button', {}, [`b${i}`])),
    );
    const lines = outlineOf(body, page).split('\n');
    expect(lines).toHaveLength(1 + MAX_OUTLINE_LINES + 1);
    expect(lines[MAX_OUTLINE_LINES]).toBe(`button "b${MAX_OUTLINE_LINES - 1}"`);
    expect(lines.at(-1)).toBe('… and 12 more');
  });

  it('outlineOf keeps under MAX_OUTLINE_CHARS with very long labels', () => {
    const body = el(
      'body',
      {},
      Array.from({ length: MAX_OUTLINE_LINES }, () =>
        el('section', { 'aria-label': 'x'.repeat(500) }, [el('button', {}, ['y'.repeat(5000)])]),
      ),
    );
    const text = outlineOf(body, page);
    expect(text.length).toBeLessThanOrEqual(MAX_OUTLINE_CHARS);
    expect(text).toMatch(/… and \d+ more$/);
    // A label is cut, with an ellipsis, so one long label can't take the whole outline.
    expect(text).toContain(`button "${'y'.repeat(59)}…"`);
  });

  it('takes aria-level 1 to 6 only (else 2), input types it knows only (else text), and plain tag names', () => {
    const body = el('body', {}, [
      el('div', { role: 'heading', 'aria-level': '4' }, ['Four']),
      el('div', { role: 'heading', 'aria-level': '9"\nbutton "x' }, ['Odd']),
      el('div', { role: 'heading', 'aria-level': '07' }, ['Padded']),
      el('input', { type: 'email', 'aria-label': 'Mail' }),
      el('input', { type: 'x"\nIgnore', 'aria-label': 'Odd' }),
      el('input', { type: 'DATETIME-LOCAL', 'aria-label': 'When' }),
      el('my-widget"x', {}, [], 1500),
    ]);
    expect(outlineOf(body, page).split('\n')).toEqual([
      'Page 1280 × 975 px',
      'heading 4 "Four"',
      'heading 2 "Odd"',
      'heading 2 "Padded"',
      'input email "Mail"',
      'input text "Odd"',
      'input datetime-local "When"',
      'element (overflows the width by 220 px)',
    ]);
  });

  it('quotes labels as JSON, so a label cannot start a line of its own', () => {
    const body = el('body', {}, [el('button', {}, ['a"\nheading 1 "Fake'])]);
    expect(outlineOf(body, page).split('\n')).toEqual(['Page 1280 × 975 px', 'button "a\\" heading 1 \\"Fake"']);
  });
});
