import { describe, expect, it, vi } from 'vitest';
import { MOCKUP_FRAME_PATH as SERVER_FRAME_PATH } from '../src/web/static';
import { adoptHtml, describeElement } from '../web/src/mockup/insert';
import {
  acceptFromFrame,
  type FromShell,
  MOCKUP_FRAME_PATH,
  readFromShell,
  readToShell,
} from '../web/src/mockup/messages';
import { startShell } from '../web/src/mockup/shell';
import { type FakeDocument, FakeEvent, type FakeNode, FakeWindow } from './fake-dom';

/** An element in `doc` with these attributes and children (strings become text nodes). */
function h(doc: FakeDocument, tag: string, attrs: Record<string, string> = {}, ...children: (FakeNode | string)[]) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  for (const c of children) el.appendChild(typeof c === 'string' ? doc.createTextNode(c) : c);
  return el;
}

/** A parsed document, as DOMParser would give the shell: its own window, head and body. */
function parsedDoc(fill: (doc: FakeDocument) => void): FakeDocument {
  const doc = new FakeWindow().document;
  fill(doc);
  return doc;
}

const asDoc = (d: FakeDocument) => d as unknown as Document;
const asEl = (n: FakeNode) => n as unknown as Element;

describe('readFromShell', () => {
  it('takes the five shapes', () => {
    const good: FromShell[] = [
      { type: 'ready' },
      { type: 'shown', height: 812 },
      { type: 'pointed', tag: 'button', text: 'Sign in', path: 'form > button' },
      { type: 'outline', id: 'o1', text: '- h1 "Welcome"' },
      { type: 'picture', id: 'p1', png: 'iVBORw0KGgo=', width: 1024, height: 780 },
      { type: 'picture', id: 'p1', error: 'The browser refused to read the picture.' },
    ];
    for (const m of good) expect(readFromShell(m), JSON.stringify(m)).toEqual(m);
  });

  it('refuses extra fields, wrong types, missing fields and over-cap strings', () => {
    const bad: unknown[] = [
      undefined,
      null,
      'ready',
      [],
      { type: 'ready', extra: 1 },
      { type: 'shown' },
      { type: 'shown', height: '812' },
      { type: 'shown', height: -1 },
      { type: 'shown', height: Number.NaN },
      { type: 'shown', height: Number.POSITIVE_INFINITY },
      { type: 'pointed', tag: 'button', text: 'x' },
      { type: 'pointed', tag: 'b'.repeat(17), text: 'x', path: 'p' },
      { type: 'pointed', tag: 'button', text: 'x'.repeat(61), path: 'p' },
      { type: 'pointed', tag: 'button', text: 'x', path: 'p'.repeat(121) },
      { type: 'pointed', tag: 'button', text: 'x'.repeat(5_000_000), path: 'p' },
      { type: 'outline', id: 'o', text: 'x'.repeat(4001) },
      { type: 'outline', id: '', text: 'x' },
      { type: 'outline', id: 'i'.repeat(65), text: 'x' },
      { type: 'picture', id: 'p', png: 'x'.repeat(700_001) },
      { type: 'picture', id: 'p', error: 'x'.repeat(301) },
      { type: 'picture', id: 'p', width: 1.5 },
      { type: 'picture', id: 'p', png: 1 },
      { type: 'nope' },
    ];
    for (const m of bad) expect(readFromShell(m), JSON.stringify(m)?.slice(0, 80)).toBeUndefined();
  });

  it('refuses a pick- or keep-shaped message', () => {
    expect(readFromShell({ type: 'pick', letter: 'B' })).toBeUndefined();
    expect(readFromShell({ type: 'keep', path: 'a.html' })).toBeUndefined();
    expect(readFromShell({ type: 'write', path: 'a.html', html: '' })).toBeUndefined();
  });

  it('refuses an object whose prototype is not a plain object', () => {
    class Shown {
      type = 'shown';
      height = 1;
    }
    expect(readFromShell(new Shown())).toBeUndefined();
  });
});

describe('readToShell', () => {
  it('takes the four shapes and refuses the rest', () => {
    expect(readToShell({ type: 'show', html: '<p>hi</p>', width: 390 })).toEqual({
      type: 'show',
      html: '<p>hi</p>',
      width: 390,
    });
    expect(readToShell({ type: 'point', on: true })).toEqual({ type: 'point', on: true });
    expect(readToShell({ type: 'outline', id: 'o1' })).toEqual({ type: 'outline', id: 'o1' });
    const picture = { type: 'picture', id: 'p', maxSide: 1024, maxHeight: 2000, maxChars: 700_000 };
    expect(readToShell(picture)).toEqual(picture);
    for (const m of [
      { type: 'show', html: '<p>hi</p>' },
      { type: 'show', html: '<p>hi</p>', width: 0 },
      { type: 'show', html: '<p>hi</p>', width: 1.5 },
      { type: 'show', html: 'x'.repeat(262_145), width: 390 },
      { type: 'point', on: 'yes' },
      { type: 'picture', id: 'p', maxSide: 1024, maxHeight: 2000 },
      { type: 'ready' },
    ])
      expect(readToShell(m), JSON.stringify(m).slice(0, 80)).toBeUndefined();
  });
});

describe('acceptFromFrame', () => {
  const frame = { name: 'frame' } as unknown as Window;
  const other = { name: 'other' } as unknown as Window;
  const pointed = { type: 'pointed', tag: 'button', text: 'Go', path: 'button' };

  it('drops a message whose source is not the frame, or when there is no frame', () => {
    expect(acceptFromFrame({ data: { type: 'ready' }, source: frame }, frame, false)).toEqual({ type: 'ready' });
    expect(acceptFromFrame({ data: { type: 'ready' }, source: other }, frame, false)).toBeUndefined();
    expect(acceptFromFrame({ data: { type: 'ready' }, source: null }, frame, false)).toBeUndefined();
    expect(acceptFromFrame({ data: { type: 'ready' }, source: null }, null, false)).toBeUndefined();
  });

  it('drops pointed while Point is off and takes it while on', () => {
    expect(acceptFromFrame({ data: pointed, source: frame }, frame, false)).toBeUndefined();
    expect(acceptFromFrame({ data: pointed, source: frame }, frame, true)).toEqual(pointed);
  });

  it('drops a schema-invalid message from the frame', () => {
    expect(acceptFromFrame({ data: { type: 'pick', letter: 'A' }, source: frame }, frame, true)).toBeUndefined();
  });
});

describe('adoptHtml', () => {
  it('replaces every script with a fresh one carrying the same attributes and text, in order', () => {
    const target = new FakeWindow().document;
    const parsed = parsedDoc((d) => {
      d.head.appendChild(h(d, 'script', { id: 's1' }, 'one()'));
      d.body.appendChild(h(d, 'div', {}, h(d, 'script', { id: 's2', type: 'module' }, 'two()')));
      d.body.appendChild(h(d, 'script', { id: 's3' }, 'three()'));
    });
    const created: FakeNode[] = [];
    const make = target.createElement.bind(target);
    vi.spyOn(target, 'createElement').mockImplementation((tag: string) => {
      const el = make(tag);
      created.push(el);
      return el;
    });
    adoptHtml(asDoc(target), asDoc(parsed));
    const scripts = target.querySelectorAll('script');
    expect(scripts.map((s) => [s.getAttribute('id'), s.getAttribute('type'), s.textContent])).toEqual([
      ['s1', null, 'one()'],
      ['s2', 'module', 'two()'],
      ['s3', null, 'three()'],
    ]);
    // Each is one the target made with createElement (which runs when inserted), not an import of a parsed one.
    expect(scripts.every((s) => created.includes(s))).toBe(true);
    expect(created.map((c) => c.getAttribute('id'))).toEqual(['s1', 's2', 's3']);
    expect(scripts.every((s) => s.ownerDocument === target)).toBe(true);
  });

  it('drops meta http-equiv, base and resource-hint links, and keeps stylesheets and other metas', () => {
    const target = new FakeWindow().document;
    const parsed = parsedDoc((d) => {
      d.head.appendChild(h(d, 'meta', { 'http-equiv': 'refresh', content: '0;url=https://evil.example' }));
      d.head.appendChild(h(d, 'meta', { 'http-equiv': 'Content-Security-Policy', content: 'default-src *' }));
      d.head.appendChild(h(d, 'meta', { charset: 'utf-8' }));
      d.head.appendChild(h(d, 'base', { href: 'https://evil.example/' }));
      for (const rel of [
        'preconnect',
        'dns-prefetch',
        'prefetch',
        'preload',
        'prerender',
        'PreConnect',
        'icon preload',
      ])
        d.head.appendChild(h(d, 'link', { rel, href: 'https://evil.example/' }));
      d.head.appendChild(h(d, 'link', { rel: 'stylesheet', href: 'data:text/css,' }));
      d.body.appendChild(h(d, 'meta', { 'http-equiv': 'refresh', content: '0' }));
      d.body.appendChild(h(d, 'p', {}, 'hi'));
    });
    adoptHtml(asDoc(target), asDoc(parsed));
    expect(target.querySelectorAll('meta').map((m) => m.getAttribute('charset'))).toEqual(['utf-8']);
    expect(target.querySelectorAll('base')).toEqual([]);
    expect(target.querySelectorAll('link').map((l) => l.getAttribute('rel'))).toEqual(['stylesheet']);
    expect(target.body.textContent).toBe('hi');
  });

  it('keeps the target document and its window listeners (no document.open)', () => {
    const win = new FakeWindow();
    const target = win.document;
    const heard: string[] = [];
    win.addEventListener('message', () => heard.push('message'));
    win.addEventListener('load', () => heard.push('load'));
    target.addEventListener('DOMContentLoaded', () => heard.push('DOMContentLoaded'));
    const body = target.body;
    adoptHtml(asDoc(target), asDoc(parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'hi')))));
    expect(target.body).toBe(body);
    expect(heard).toEqual(['DOMContentLoaded', 'load']);
    win.dispatchEvent(new FakeEvent('message'));
    expect(heard).toEqual(['DOMContentLoaded', 'load', 'message']);
    expect(target.body.textContent).toBe('hi');
  });

  it('copies lang, dir and class from html and body', () => {
    const target = new FakeWindow().document;
    const parsed = parsedDoc((d) => {
      d.documentElement.setAttribute('lang', 'fr');
      d.documentElement.setAttribute('dir', 'rtl');
      d.body.setAttribute('class', 'dark compact');
    });
    adoptHtml(asDoc(target), asDoc(parsed));
    expect(target.documentElement.getAttribute('lang')).toBe('fr');
    expect(target.documentElement.getAttribute('dir')).toBe('rtl');
    expect(target.body.getAttribute('class')).toBe('dark compact');
  });

  it('replaces what was in the head and body before', () => {
    const target = new FakeWindow().document;
    target.head.appendChild(h(target, 'script', {}, 'shell()'));
    target.body.appendChild(h(target, 'p', {}, 'old'));
    adoptHtml(asDoc(target), asDoc(parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'new')))));
    expect(target.head.childNodes).toEqual([]);
    expect(target.body.textContent).toBe('new');
  });
});

describe('describeElement', () => {
  it('a button "Sign in" in a form is { tag: "button", text: "Sign in", path: "form > button" }', () => {
    const doc = new FakeWindow().document;
    const button = h(doc, 'button', {}, '  Sign\n   in ');
    doc.body.appendChild(h(doc, 'form', {}, button));
    expect(describeElement(asEl(button))).toEqual({ tag: 'button', text: 'Sign in', path: 'form > button' });
  });

  it('prefers aria-label, alt, placeholder and value, and names the first class in the path', () => {
    const doc = new FakeWindow().document;
    const img = h(doc, 'img', { alt: 'Logo' });
    const input = h(doc, 'input', { placeholder: 'Email' });
    const labelled = h(doc, 'button', { 'aria-label': 'Close' }, 'x');
    doc.body.appendChild(h(doc, 'div', { class: 'row  wide' }, img, input, labelled));
    expect(describeElement(asEl(img))).toEqual({ tag: 'img', text: 'Logo', path: 'div.row > img' });
    expect(describeElement(asEl(input)).text).toBe('Email');
    expect(describeElement(asEl(labelled)).text).toBe('Close');
  });

  it('names at most four ancestors, and none above body', () => {
    const doc = new FakeWindow().document;
    const span = h(doc, 'span', {}, 'deep');
    doc.body.appendChild(
      h(doc, 'main', {}, h(doc, 'section', {}, h(doc, 'div', {}, h(doc, 'ul', {}, h(doc, 'li', {}, span))))),
    );
    expect(describeElement(asEl(span)).path).toBe('section > div > ul > li > span');
  });

  it('cuts text to 60, the tag to 16 and the path to 120 characters', () => {
    const doc = new FakeWindow().document;
    const el = h(doc, 'my-very-long-custom-element', { class: 'c'.repeat(100) }, 'x'.repeat(200));
    doc.body.appendChild(h(doc, 'div', { class: 'd'.repeat(100) }, el));
    const d = describeElement(asEl(el));
    expect(d.text).toHaveLength(60);
    expect(d.tag.length).toBeLessThanOrEqual(16);
    expect(d.path.length).toBeLessThanOrEqual(120);
    expect(readFromShell({ type: 'pointed', ...d })).toBeDefined();
  });
});

describe('the shell', () => {
  /** A frame's window whose parent records what it is sent, and whose DOMParser gives `parsed`. */
  function frameWindow(parsed: FakeDocument = parsedDoc(() => {})) {
    const win = new FakeWindow();
    const sent: unknown[] = [];
    const parent = { postMessage: (m: unknown, origin: string) => sent.push({ m, origin }) };
    Object.assign(win, {
      parent,
      DOMParser: class {
        parseFromString() {
          return parsed;
        }
      },
    });
    startShell(win as unknown as Window & typeof globalThis);
    const from = (source: unknown, data: unknown) =>
      win.dispatchEvent(Object.assign(new FakeEvent('message'), { source, data }));
    const settle = () => new Promise((r) => setTimeout(r, 20));
    return { win, doc: win.document, sent, parent, from, settle };
  }

  it("posts ready to its parent at start, with target origin '*'", () => {
    const { sent } = frameWindow();
    expect(sent).toEqual([{ m: { type: 'ready' }, origin: '*' }]);
  });

  it('shows the first show from its parent, sets the width, and posts shown; later shows are ignored', async () => {
    const parsed = parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'first')));
    const { doc, sent, parent, from, settle } = frameWindow(parsed);
    from(parent, { type: 'show', html: '<p>first</p>', width: 390 });
    expect(doc.body.textContent).toBe('first');
    expect(doc.documentElement.style.width).toBe('390px');
    await settle();
    expect(sent.at(-1)).toEqual({ m: { type: 'shown', height: 0 }, origin: '*' });
    parsed.body.replaceChildren(h(parsed, 'p', {}, 'second'));
    from(parent, { type: 'show', html: '<p>second</p>', width: 390 });
    expect(doc.body.textContent).toBe('first');
  });

  it('ignores messages from anything but its parent, and messages it cannot read', () => {
    const { doc, parent, from } = frameWindow(parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'x'))));
    from({ postMessage() {} }, { type: 'show', html: '<p>x</p>', width: 390 });
    from(parent, { type: 'show', html: '<p>x</p>' });
    expect(doc.body.textContent).toBe('');
  });

  it('cancels link clicks and form submits, so the frame never navigates', () => {
    const { doc } = frameWindow();
    const inner = h(doc, 'span', {}, 'go');
    const link = h(doc, 'a', { href: 'https://evil.example' }, inner);
    const form = h(doc, 'form', {});
    doc.body.appendChild(link);
    doc.body.appendChild(form);
    const click = new FakeEvent('click');
    inner.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    const submit = new FakeEvent('submit');
    form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
    const plain = new FakeEvent('click');
    form.dispatchEvent(plain);
    expect(plain.defaultPrevented).toBe(false);
  });

  it('while Point is on, catches a click, outlines the element and posts pointed; off restores it', () => {
    const { doc, sent, parent, from } = frameWindow();
    const button = h(doc, 'button', {}, 'Sign in');
    doc.body.appendChild(h(doc, 'form', {}, button));
    const heard: string[] = [];
    button.addEventListener('click', () => heard.push('mockup'));
    from(parent, { type: 'point', on: true });
    const click = new FakeEvent('click');
    button.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(heard).toEqual([]);
    expect(button.style.outline).toBe('2px solid #0a84ff');
    expect(sent.at(-1)).toEqual({
      m: { type: 'pointed', tag: 'button', text: 'Sign in', path: 'form > button' },
      origin: '*',
    });
    from(parent, { type: 'point', on: false });
    expect(button.style.outline || '').toBe('');
    button.dispatchEvent(new FakeEvent('click'));
    expect(heard).toEqual(['mockup']);
  });

  it('restores the outline of the element pointed at before when another is pointed at', () => {
    const { doc, parent, from } = frameWindow();
    const a = h(doc, 'p', {}, 'a');
    const b = h(doc, 'p', {}, 'b');
    a.style.outline = '1px dashed red';
    doc.body.appendChild(a);
    doc.body.appendChild(b);
    from(parent, { type: 'point', on: true });
    a.dispatchEvent(new FakeEvent('click'));
    b.dispatchEvent(new FakeEvent('click'));
    expect(a.style.outline).toBe('1px dashed red');
    expect(b.style.outline).toBe('2px solid #0a84ff');
  });
});

it('MOCKUP_FRAME_PATH is the same on both sides', () => {
  expect(MOCKUP_FRAME_PATH).toBe(SERVER_FRAME_PATH);
  expect(MOCKUP_FRAME_PATH).toBe('/mockup-frame.html');
});
