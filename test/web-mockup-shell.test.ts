import { describe, expect, it, vi } from 'vitest';
import { MOCKUP_FRAME_PATH as SERVER_FRAME_PATH } from '../src/web/static';
import { adoptHtml, appendHtml, describeElement, LOADED_EVENTS_SCRIPT, removeUnwanted } from '../web/src/mockup/insert';
import {
  acceptFromFrame,
  type FromShell,
  frameReader,
  MOCKUP_FRAME_PATH,
  readFromShell,
  readToShell,
} from '../web/src/mockup/messages';
import { RTC_NAMES, startShell } from '../web/src/mockup/shell';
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

describe('frameReader', () => {
  const frame = { name: 'frame' } as unknown as Window;
  const pointed = { data: { type: 'pointed', tag: 'button', text: 'Go', path: 'button' }, source: frame };

  it('takes one point per press of Point: a second in a row is dropped until Point is pressed again', () => {
    const reader = frameReader(() => frame);
    expect(reader.read(pointed)).toBeUndefined();
    reader.setPointing(true);
    expect(reader.read(pointed)?.type).toBe('pointed');
    expect(reader.read(pointed)).toBeUndefined();
    expect(reader.read({ data: { type: 'shown', height: 10 }, source: frame })?.type).toBe('shown');
    reader.setPointing(true);
    expect(reader.read(pointed)?.type).toBe('pointed');
  });

  it('a flood of points from a mockup script while Point is on gives one', () => {
    const reader = frameReader(() => frame);
    reader.setPointing(true);
    const taken = Array.from({ length: 10_000 }, () => reader.read(pointed)).filter(Boolean);
    expect(taken).toHaveLength(1);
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
    // s2 is a module, so the script that sends the loaded events comes last; it is checked in its own test.
    const scripts = target.querySelectorAll('script').filter((s) => !s.hasAttribute('data-quail-loaded'));
    expect(scripts.map((s) => [s.getAttribute('id'), s.getAttribute('type'), s.textContent])).toEqual([
      ['s1', null, 'one()'],
      ['s2', 'module', 'two()'],
      ['s3', null, 'three()'],
    ]);
    // Each is one the target made with createElement (which runs when inserted), not an import of a parsed one.
    expect(scripts.every((s) => created.includes(s))).toBe(true);
    expect(created.map((c) => c.getAttribute('id'))).toEqual(['s1', 's2', 's3', null]);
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

  it('drops frames, objects and embeds, wherever they are', () => {
    const target = new FakeWindow().document;
    const parsed = parsedDoc((d) => {
      d.body.appendChild(h(d, 'iframe', { src: 'about:blank' }));
      d.body.appendChild(h(d, 'div', {}, h(d, 'object', {}), h(d, 'embed', {}), h(d, 'p', {}, 'kept')));
      d.body.appendChild(h(d, 'frameset', {}, h(d, 'frame', {})));
    });
    adoptHtml(asDoc(target), asDoc(parsed));
    for (const tag of ['iframe', 'frame', 'frameset', 'object', 'embed'])
      expect(target.querySelectorAll(tag), tag).toEqual([]);
    expect(target.body.textContent).toBe('kept');
  });

  it('removeUnwanted removes the root itself when it is one, and those under it, and leaves text', () => {
    const doc = new FakeWindow().document;
    const iframe = h(doc, 'iframe', {});
    doc.body.appendChild(iframe);
    removeUnwanted(iframe as unknown as Node);
    expect(iframe.parentNode).toBeNull();
    const text = doc.createTextNode('t');
    doc.body.appendChild(text);
    removeUnwanted(text as unknown as Node);
    expect(text.parentNode).toBe(doc.body);
  });

  it('with a module script, sends DOMContentLoaded and load from a module queued after it, not at once', () => {
    const win = new FakeWindow();
    const target = win.document;
    const heard: string[] = [];
    win.addEventListener('load', () => heard.push('load'));
    const parsed = parsedDoc((d) => {
      d.body.appendChild(h(d, 'script', { type: 'module' }, 'mod()'));
      d.body.appendChild(h(d, 'script', {}, 'classic()'));
    });
    adoptHtml(asDoc(target), asDoc(parsed));
    expect(heard).toEqual([]);
    const scripts = target.body.querySelectorAll('script') as unknown as (FakeNode & { async?: boolean })[];
    expect(scripts.map((s) => s.textContent)).toEqual(['mod()', 'classic()', LOADED_EVENTS_SCRIPT]);
    expect(scripts[0].async).toBe(false);
    expect(scripts[2].getAttribute('type')).toBe('module');
    expect(scripts[2].async).toBe(false);
    expect(LOADED_EVENTS_SCRIPT).toContain('DOMContentLoaded');
    expect(LOADED_EVENTS_SCRIPT).toContain("'load'");
  });

  it('appendHtml adds what was parsed to the end of the body, cleaned, with fresh scripts', () => {
    const target = new FakeWindow().document;
    target.body.appendChild(h(target, 'p', {}, 'before'));
    appendHtml(
      asDoc(target),
      asDoc(
        parsedDoc((d) => {
          d.head.appendChild(h(d, 'base', { href: 'https://evil.example/' }));
          d.body.appendChild(h(d, 'i', {}, 'after'));
          d.body.appendChild(h(d, 'embed', {}));
        }),
      ),
    );
    expect(target.body.textContent).toBe('beforeafter');
    expect(target.querySelectorAll('base')).toEqual([]);
    expect(target.querySelectorAll('embed')).toEqual([]);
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

  it('reads html and head as body, and leaves out style, script, noscript and template text', () => {
    const doc = new FakeWindow().document;
    doc.head.appendChild(h(doc, 'style', {}, 'p{color:red}'));
    doc.body.appendChild(h(doc, 'script', {}, 'var x = 1;'));
    doc.body.appendChild(h(doc, 'p', {}, 'Hi'));
    doc.body.appendChild(h(doc, 'noscript', {}, 'no'));
    doc.body.appendChild(h(doc, 'template', {}, 'later'));
    expect(describeElement(asEl(doc.documentElement))).toEqual({ tag: 'html', text: 'Hi', path: '' });
    expect(describeElement(asEl(doc.head)).text).toBe('Hi');
    expect(describeElement(asEl(doc.body)).text).toBe('Hi');
  });

  it('stops collecting text once it has 60 characters', () => {
    const doc = new FakeWindow().document;
    const many = Array.from({ length: 500 }, () => h(doc, 'span', {}, 'word '));
    const div = h(doc, 'div', {}, ...many);
    doc.body.appendChild(div);
    expect(describeElement(asEl(div)).text).toBe('word '.repeat(12).trim());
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
  /** The records a MutationObserver callback is given: the nodes added. */
  type Added = { addedNodes: FakeNode[] }[];

  /**
   * A frame's window whose parent records what it is sent, whose DOMParser gives `parsed` (or what `parse` makes of
   * the HTML), and whose MutationObserver hands its callback to the test. `before` runs on the window first.
   */
  function frameWindow(
    parsed: FakeDocument | ((html: string) => FakeDocument) = parsedDoc(() => {}),
    before: (win: FakeWindow) => void = () => {},
  ) {
    const win = new FakeWindow();
    const sent: unknown[] = [];
    const waiting: { match: (m: unknown) => boolean; resolve: () => void }[] = [];
    const parent = {
      postMessage: (m: unknown, origin: string) => {
        sent.push({ m, origin });
        for (const w of waiting.filter((w) => w.match(m))) w.resolve();
      },
    };
    const observers: { callback: (records: Added) => void; target?: unknown; options?: unknown }[] = [];
    Object.assign(win, {
      parent,
      DOMParser: class {
        parseFromString(html: string) {
          return typeof parsed === 'function' ? parsed(html) : parsed;
        }
      },
      MutationObserver: class {
        constructor(callback: (records: Added) => void) {
          observers.push({ callback });
        }
        observe(target: unknown, options: unknown) {
          Object.assign(observers[observers.length - 1], { target, options });
        }
      },
    });
    before(win);
    startShell(win as unknown as Window & typeof globalThis);
    const from = (source: unknown, data: unknown, isTrusted = true) =>
      win.dispatchEvent(Object.assign(new FakeEvent('message'), { source, data, isTrusted }));
    /**
     * Resolves once the shell has posted a message of this type, at once if it has. The shell posts `shown` after two
     * animation frames, so a test waits for the message itself rather than for a time that a loaded machine overruns.
     */
    const posted = (type: string) =>
      new Promise<void>((resolve) => {
        const match = (m: unknown) => (m as { type?: unknown } | null)?.type === type;
        if (sent.some((s) => match((s as { m: unknown }).m))) resolve();
        else waiting.push({ match, resolve });
      });
    return { win, doc: win.document, sent, parent, from, posted, observers };
  }

  it('takes away the WebRTC constructors before any mockup runs, for good', () => {
    const { win } = frameWindow(undefined, (w) => {
      for (const name of RTC_NAMES) Object.assign(w, { [name]: class {} });
    });
    expect(RTC_NAMES).toEqual(
      expect.arrayContaining([
        'RTCPeerConnection',
        'webkitRTCPeerConnection',
        'RTCDataChannel',
        'RTCSessionDescription',
        'RTCIceCandidate',
      ]),
    );
    for (const name of RTC_NAMES) {
      const d = Object.getOwnPropertyDescriptor(win, name);
      expect(d, name).toMatchObject({ value: undefined, writable: false, configurable: false });
    }
  });

  it('ignores a message from its parent that the browser did not send (isTrusted false)', () => {
    const { doc, parent, from } = frameWindow(parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'x'))));
    from(parent, { type: 'show', html: '<p>x</p>', width: 390 }, false);
    expect(doc.body.textContent).toBe('');
    from(parent, { type: 'show', html: '<p>x</p>', width: 390 });
    expect(doc.body.textContent).toBe('x');
  });

  it('removes a frame or embed a mockup script inserts later, wherever it is put', () => {
    const { doc, observers } = frameWindow();
    expect(observers).toHaveLength(1);
    expect(observers[0].target).toBe(doc.documentElement);
    expect(observers[0].options).toEqual({ childList: true, subtree: true });
    const iframe = h(doc, 'iframe', { srcdoc: '<p>x</p>' });
    const embed = h(doc, 'embed', {});
    const wrapper = h(doc, 'div', {}, h(doc, 'span', {}, embed), 'kept');
    const link = h(doc, 'link', { rel: 'dns-prefetch', href: 'https://leak.example' });
    doc.body.appendChild(iframe);
    doc.body.appendChild(wrapper);
    doc.head.appendChild(link);
    observers[0].callback([{ addedNodes: [iframe] }, { addedNodes: [wrapper] }, { addedNodes: [link] }]);
    expect(iframe.parentNode).toBeNull();
    expect(embed.parentNode).toBeNull();
    expect(link.parentNode).toBeNull();
    expect(wrapper.parentNode).toBe(doc.body);
    expect(wrapper.textContent).toBe('kept');
  });

  it('makes document.open do nothing and document.write add its HTML to the body, scripts running', () => {
    const shown = parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'shown')));
    const written = parsedDoc((d) => {
      d.head.appendChild(h(d, 'style', {}, 'p{}'));
      d.body.appendChild(h(d, 'b', {}, 'written'));
      d.body.appendChild(h(d, 'script', { id: 'w' }, 'w()'));
      d.body.appendChild(h(d, 'iframe', {}));
    });
    const { win, doc, parent, from, sent } = frameWindow((html) => (html.includes('written') ? written : shown));
    from(parent, { type: 'show', html: '<p>shown</p>', width: 390 });
    const made: FakeNode[] = [];
    const make = doc.createElement.bind(doc);
    vi.spyOn(doc, 'createElement').mockImplementation((tag: string) => {
      const el = make(tag);
      made.push(el);
      return el;
    });
    const d = doc as unknown as Document;
    expect(d.open()).toBe(d);
    expect(doc.body.textContent).toBe('shown');
    d.write('<b>written</b>', '<script id="w">w()</script>');
    d.writeln('<b>written</b>');
    expect(doc.body.querySelectorAll('b')).toHaveLength(2);
    expect(doc.body.querySelectorAll('iframe')).toEqual([]);
    const scripts = doc.body.querySelectorAll('script');
    expect(scripts.map((s) => s.getAttribute('id'))).toEqual(['w', 'w']);
    expect(scripts.every((s) => made.includes(s))).toBe(true);
    for (const name of ['open', 'write', 'writeln'])
      expect(Object.getOwnPropertyDescriptor(doc, name), name).toMatchObject({ configurable: false, writable: false });
    // The shell still hears its parent.
    from(parent, { type: 'point', on: true });
    doc.body.querySelector('b')?.dispatchEvent(new FakeEvent('click'));
    expect((sent.at(-1) as { m: { type: string } }).m.type).toBe('pointed');
    expect(win).toBeDefined();
  });

  it("posts ready to its parent at start, with target origin '*'", () => {
    const { sent } = frameWindow();
    expect(sent).toEqual([{ m: { type: 'ready' }, origin: '*' }]);
  });

  it('shows the first show from its parent, sets the width, and posts shown; later shows are ignored', async () => {
    const parsed = parsedDoc((d) => d.body.appendChild(h(d, 'p', {}, 'first')));
    const { doc, sent, parent, from, posted } = frameWindow(parsed);
    from(parent, { type: 'show', html: '<p>first</p>', width: 390 });
    expect(doc.body.textContent).toBe('first');
    expect(doc.documentElement.style.width).toBe('390px');
    await posted('shown');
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
