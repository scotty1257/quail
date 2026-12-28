/**
 * Just enough of a browser document for React's client renderer to mount a component, run its effects and deliver
 * key, pointer and focus events through its root listener, with no DOM library. It keeps a tree, attributes, the
 * focused element (`document.activeElement`), and capture-then-bubble dispatch along the tree up to the window.
 * Layout, styles and selectors are not modelled: a test that needs them reads app.css instead.
 */

import { vi } from 'vitest';

const ELEMENT_NODE = 1;
const TEXT_NODE = 3;
const COMMENT_NODE = 8;
const DOCUMENT_NODE = 9;

type Listener = { fn: (e: FakeEvent) => void; capture: boolean };

/** The elements `:disabled` can match: the form controls a `disabled` attribute turns off. */
const FORM_CONTROLS = new Set(['button', 'input', 'select', 'textarea', 'fieldset', 'optgroup', 'option']);

/** Longer than any grace period a card gives before a key may answer it. */
const READING_MS = 1000;

/** An event as the fake tree dispatches it: the fields React's synthetic events read, and propagation control. */
export class FakeEvent {
  target: FakeNode | FakeWindow | null = null;
  currentTarget: FakeNode | FakeWindow | null = null;
  eventPhase = 0;
  defaultPrevented = false;
  stopped = false;
  /** When it happened, on the page's own clock, as a browser gives it. */
  timeStamp = performance.now();
  readonly bubbles: boolean;
  readonly cancelable = true;
  key = '';
  ctrlKey = false;
  metaKey = false;
  altKey = false;
  shiftKey = false;
  button = 0;
  buttons = 0;
  relatedTarget: FakeNode | null = null;
  isComposing = false;
  repeat = false;
  keyCode = 0;
  constructor(
    readonly type: string,
    init: Partial<
      Pick<
        FakeEvent,
        | 'key'
        | 'ctrlKey'
        | 'metaKey'
        | 'altKey'
        | 'shiftKey'
        | 'relatedTarget'
        | 'isComposing'
        | 'repeat'
        | 'keyCode'
        | 'timeStamp'
      >
    > & {
      bubbles?: boolean;
    } = {},
  ) {
    this.bubbles = init.bubbles ?? true;
    Object.assign(this, init);
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this.stopped = true;
  }
  stopImmediatePropagation() {
    this.stopped = true;
  }
  /** The nodes the event passes through, from its target up to the window, as dispatch set them. */
  path: (FakeNode | FakeWindow)[] = [];
  composedPath() {
    return this.path;
  }
}

class Listeners {
  private readonly map = new Map<string, Listener[]>();
  addEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    const list = this.map.get(type) ?? [];
    if (!list.some((l) => l.fn === fn && l.capture === capture)) list.push({ fn, capture });
    this.map.set(type, list);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    const capture = typeof options === 'boolean' ? options : !!options?.capture;
    this.map.set(
      type,
      (this.map.get(type) ?? []).filter((l) => l.fn !== fn || l.capture !== capture),
    );
  }
  /** Runs this node's listeners for one phase; false once a listener stopped the event. */
  run(node: FakeNode | FakeWindow, e: FakeEvent, capture: boolean): boolean {
    for (const l of [...(this.map.get(e.type) ?? [])]) {
      if (l.capture !== capture && e.eventPhase !== 2) continue;
      e.currentTarget = node;
      l.fn.call(node, e);
    }
    return !e.stopped;
  }
}

/** A node of the tree: an element, a text node, a comment or the document. */
export class FakeNode {
  readonly listeners = new Listeners();
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  readonly attributes = new Map<string, string>();
  readonly style: Record<string, unknown> & {
    setProperty: (k: string, v: string) => void;
    removeProperty: (k: string) => void;
    getPropertyValue: (k: string) => string;
  };
  nodeValue: string | null = null;
  value = '';
  onclick: unknown = null;
  constructor(
    readonly nodeType: number,
    readonly nodeName: string,
    readonly ownerDocument: FakeDocument | null,
    readonly namespaceURI = 'http://www.w3.org/1999/xhtml',
  ) {
    const style: Record<string, unknown> = {};
    this.style = Object.assign(style, {
      setProperty: (k: string, v: string) => {
        style[k] = v;
      },
      removeProperty: (k: string) => {
        delete style[k];
      },
      // Astryx's gesture host reads a pressable's touch-action before it writes its own.
      getPropertyValue: (k: string) => String(style[k] ?? ''),
    });
  }
  get tagName() {
    return this.nodeName;
  }
  get localName() {
    return this.nodeName.toLowerCase();
  }
  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get nextSibling(): FakeNode | null {
    const siblings = this.parentNode?.childNodes ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get children() {
    return this.childNodes.filter((c) => c.nodeType === ELEMENT_NODE);
  }
  get textContent(): string {
    if (this.nodeType === TEXT_NODE || this.nodeType === COMMENT_NODE) return this.nodeValue ?? '';
    return this.childNodes.map((c) => (c.nodeType === COMMENT_NODE ? '' : c.textContent)).join('');
  }
  set textContent(text: string) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    if (text !== '' && this.ownerDocument) this.appendChild(this.ownerDocument.createTextNode(text));
  }
  get data() {
    return this.nodeValue ?? '';
  }
  set data(v: string) {
    this.nodeValue = v;
  }
  /** Its data- attributes by their camel-cased names, read only: Astryx finds a segment by its data-value. */
  get dataset(): Record<string, string> {
    const data: Record<string, string> = {};
    for (const [name, value] of this.attributes) {
      if (name.startsWith('data-')) data[name.slice(5).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())] = value;
    }
    return data;
  }
  get className() {
    return this.getAttribute('class') ?? '';
  }
  set className(v: string) {
    this.setAttribute('class', v);
  }
  appendChild(child: FakeNode) {
    return this.insertBefore(child, null);
  }
  insertBefore(child: FakeNode, before: FakeNode | null) {
    child.parentNode?.removeChild(child);
    const at = before ? this.childNodes.indexOf(before) : -1;
    this.childNodes.splice(at === -1 ? this.childNodes.length : at, 0, child);
    child.parentNode = this;
    return child;
  }
  /** Adds `nodes` at the end: Astryx's gesture host appends the style element that holds its touch-action rule. */
  append(...nodes: FakeNode[]) {
    for (const n of nodes) this.appendChild(n);
  }
  /** Takes this node out of the tree. */
  remove() {
    this.parentNode?.removeChild(this);
  }
  /** Replaces every child with `nodes`, in order. */
  replaceChildren(...nodes: FakeNode[]) {
    for (const c of [...this.childNodes]) this.removeChild(c);
    for (const n of nodes) this.appendChild(n);
  }
  /** Puts `node` where this node is. */
  replaceWith(node: FakeNode) {
    const parent = this.parentNode;
    if (!parent) return;
    parent.insertBefore(node, this);
    parent.removeChild(this);
  }
  /** A copy of this node owned by `doc`, with its children when `deep`. */
  cloneInto(doc: FakeDocument, deep: boolean): FakeNode {
    const copy = new FakeNode(this.nodeType, this.nodeName, doc, this.namespaceURI);
    copy.nodeValue = this.nodeValue;
    for (const [k, v] of this.attributes) copy.attributes.set(k, v);
    if (deep) for (const c of this.childNodes) copy.appendChild(c.cloneInto(doc, true));
    return copy;
  }
  removeChild(child: FakeNode) {
    const at = this.childNodes.indexOf(child);
    if (at !== -1) this.childNodes.splice(at, 1);
    child.parentNode = null;
    const doc = this.ownerDocument ?? (this as unknown as FakeDocument);
    if (doc.activeElement && child.contains(doc.activeElement)) doc.activeElement = doc.body;
    return child;
  }
  contains(node: FakeNode | null): boolean {
    for (let n = node; n; n = n.parentNode) if (n === this) return true;
    return false;
  }
  getRootNode(): FakeNode {
    let n: FakeNode = this;
    while (n.parentNode) n = n.parentNode;
    return n;
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name.toLowerCase(), String(value));
  }
  setAttributeNS(_ns: string | null, name: string, value: string) {
    this.setAttribute(name, value);
  }
  getAttribute(name: string) {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }
  hasAttribute(name: string) {
    return this.attributes.has(name.toLowerCase());
  }
  /** Read by vitest when it prints an element in a failed expectation. */
  getAttributeNames() {
    return [...this.attributes.keys()];
  }
  removeAttribute(name: string) {
    this.attributes.delete(name.toLowerCase());
  }
  toggleAttribute(name: string, on = !this.hasAttribute(name)) {
    if (on) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return on;
  }
  addEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners.addEventListener(type, fn, options);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners.removeEventListener(type, fn, options);
  }
  /** A text box's selection, as a browser sets it. */
  setSelectionRange(start: number, end: number) {
    Object.assign(this, { selectionStart: start, selectionEnd: end });
  }
  /** Gives this element the focus, as a browser does: blur on the old element, then focus and focusin on this one. */
  focus() {
    const doc = this.ownerDocument;
    if (!doc || doc.activeElement === this) return;
    const before = doc.activeElement;
    doc.activeElement = this;
    if (before && before !== doc.body) {
      dispatch(before, new FakeEvent('blur', { bubbles: false, relatedTarget: this }));
      dispatch(before, new FakeEvent('focusout', { relatedTarget: this }));
    }
    dispatch(this, new FakeEvent('focus', { bubbles: false, relatedTarget: before }));
    dispatch(this, new FakeEvent('focusin', { relatedTarget: before }));
  }
  blur() {
    const doc = this.ownerDocument;
    if (doc?.activeElement === this) doc.activeElement = doc.body;
  }
  /** An event the page made itself (a CustomEvent) goes as a fake one: only a browser can give a real one a target. */
  dispatchEvent(e: FakeEvent | Event) {
    const event = e instanceof FakeEvent ? e : new FakeEvent(e.type, { bubbles: e.bubbles });
    dispatch(this, event);
    return !event.defaultPrevented;
  }
  /** How often something scrolled this element into view: the fake lays nothing out, so it only counts. */
  scrolledIntoView = 0;
  scrollIntoView() {
    this.scrolledIntoView++;
  }
  /** A canvas's 2D context: none, as in a browser that can't give one, unless a test puts its own here. */
  getContext(): object | null {
    return null;
  }
  getBoundingClientRect() {
    return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  /** The fake lays nothing out, so only the `hidden` attribute hides an element and what is in it. */
  checkVisibility(): boolean {
    return !this.closest('[hidden]');
  }
  /** One box, as an element that is laid out has: a tooltip asks before it opens on a button that takes the focus. */
  getClientRects(): { x: number; y: number; width: number; height: number }[] {
    return [this.getBoundingClientRect()];
  }
  get isConnected(): boolean {
    return this.getRootNode().nodeType === DOCUMENT_NODE;
  }
  /**
   * Whether this element matches a selector list of simple compounds: a tag, `*`, `.class`, `#id`, `[attr]`,
   * `[attr="value"]`, and `:not(…)` of one such compound (Astryx asks `[contenteditable]:not([contenteditable="false"])`
   * of the target of every key), `:focus-visible` alone, which the focused element matches: the fake's focus is
   * a keyboard's (Astryx asks it of a button as it takes the focus), and `:disabled` as a compound of its own, a form
   * control with the attribute (Astryx asks it of what a pointer presses). `:popover-open`, first in its compound,
   * matches an element a test gave a `popoverOpen` attribute: the fake has no top layer. Any other
   * combinator or pseudo-class is an error, so a test never passes on a selector it misread.
   */
  matches(selectors: string): boolean {
    if (this.nodeType !== ELEMENT_NODE) return false;
    if (selectors === ':focus-visible') return this.ownerDocument?.activeElement === this;
    return selectors.split(',').some((compound) => {
      if (compound.trim() === ':disabled') return FORM_CONTROLS.has(this.localName) && this.hasAttribute('disabled');
      const negated: string[] = [];
      const positive = compound.trim().replace(/:not\(([^()]*)\)/g, (_, inner: string) => {
        negated.push(inner);
        return '';
      });
      if (negated.some((inner) => this.matches(inner))) return false;
      const shown = positive.replace(/^:popover-open/, '[popoverOpen]');
      const parts = shown.match(/^([a-zA-Z*][\w-]*)?((?:\.[\w-]+|#[\w-]+|\[[\w-]+(?:="[^"]*")?\])*)$/);
      if (!parts) throw new Error(`the fake document cannot match the selector: ${compound}`);
      const [, tag, rest] = parts;
      if (tag && tag !== '*' && tag.toUpperCase() !== this.nodeName.toUpperCase()) return false;
      return [...rest.matchAll(/\.([\w-]+)|#([\w-]+)|\[([\w-]+)(?:="([^"]*)")?\]/g)].every(
        ([, cls, id, attr, value]) => {
          if (cls) return this.className.split(/\s+/).includes(cls);
          if (id) return this.getAttribute('id') === id;
          return value === undefined ? this.hasAttribute(attr) : this.getAttribute(attr) === value;
        },
      );
    });
  }
  closest(selectors: string): FakeNode | null {
    for (let n: FakeNode | null = this; n; n = n.parentNode) if (n.matches(selectors)) return n;
    return null;
  }
  querySelectorAll(selectors: string): FakeNode[] {
    // Astryx's Collapsible looks for its chevron among its trigger's own children.
    const child = /^:scope > ([^\s,]+)$/.exec(selectors)?.[1];
    if (child) return this.childNodes.filter((n) => n.nodeType === ELEMENT_NODE && n.matches(child));
    return this.findAll((n) => n.matches(selectors));
  }
  querySelector(selectors: string): FakeNode | null {
    return this.querySelectorAll(selectors)[0] ?? null;
  }
  /** Every element under this one, depth first, that `test` accepts. */
  findAll(test: (n: FakeNode) => boolean): FakeNode[] {
    return this.childNodes.flatMap((c) => [...(c.nodeType === ELEMENT_NODE && test(c) ? [c] : []), ...c.findAll(test)]);
  }
}

/** The window: the top of every event's path, with the globals React and the components read from it. */
export class FakeWindow {
  readonly listeners = new Listeners();
  event: FakeEvent | undefined = undefined;
  readonly document: FakeDocument;
  readonly HTMLIFrameElement = class {};
  /** The window's Event constructor: code that makes its own events (the mockup shell) reads it here. */
  readonly Event = FakeEvent;
  constructor() {
    this.document = new FakeDocument(this);
  }
  addEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners.addEventListener(type, fn, options);
  }
  removeEventListener(type: string, fn: (e: FakeEvent) => void, options?: boolean | { capture?: boolean }) {
    this.listeners.removeEventListener(type, fn, options);
  }
  /** Runs the window's own listeners for `e`, as an event dispatched at the window does. */
  dispatchEvent(e: FakeEvent) {
    e.target = this;
    e.path = [this];
    e.eventPhase = 2;
    this.listeners.run(this, e, true);
    e.eventPhase = 0;
    e.currentTarget = null;
    return !e.defaultPrevented;
  }
  /** The media queries that match, such as `(prefers-reduced-motion: reduce)`: none, unless a test adds one. */
  readonly matching = new Set<string>();
  matchMedia(query: string) {
    return {
      media: query,
      matches: this.matching.has(query),
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    };
  }
  getComputedStyle() {
    return { getPropertyValue: () => '' };
  }
  requestAnimationFrame(fn: (t: number) => void) {
    return setTimeout(() => fn(Date.now()), 0) as unknown as number;
  }
  cancelAnimationFrame(id: number) {
    clearTimeout(id);
  }
  setTimeout(fn: () => void, ms?: number) {
    return setTimeout(fn, ms) as unknown as number;
  }
  clearTimeout(id: number) {
    clearTimeout(id);
  }
  /** Waits for the next frame, then gives the time of a key pressed once someone has read what it shows. */
  async read(): Promise<number> {
    await new Promise((drawn) => this.requestAnimationFrame(drawn));
    return performance.now() + READING_MS;
  }
}

export class FakeDocument extends FakeNode {
  activeElement: FakeNode | null = null;
  /**
   * Says the document has input events, as every browser does. Without it React falls back to its old-IE polyfill,
   * which watches the last focused field and fails on a key pressed after that field has gone (a form closed by Back).
   */
  oninput = null;
  /** A page with a doctype renders in standards mode; KaTeX refuses to typeset in any other. */
  readonly compatMode = 'CSS1Compat';
  readonly documentElement: FakeNode;
  readonly head: FakeNode;
  readonly body: FakeNode;
  constructor(readonly defaultView: FakeWindow) {
    super(DOCUMENT_NODE, '#document', null);
    this.documentElement = this.createElement('html');
    this.head = this.createElement('head');
    this.body = this.createElement('body');
    this.appendChild(this.documentElement);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }
  createElement(tag: string) {
    const node = new FakeNode(ELEMENT_NODE, tag.toUpperCase(), this);
    // A text field has a caret, which React reads on every key pressed in it (its onSelect event).
    if (node.localName === 'textarea' || node.localName === 'input') {
      Object.assign(node, { selectionStart: 0, selectionEnd: 0 });
    }
    return node;
  }
  createElementNS(ns: string, tag: string) {
    return new FakeNode(ELEMENT_NODE, tag, this, ns);
  }
  createTextNode(text: string) {
    const node = new FakeNode(TEXT_NODE, '#text', this);
    node.nodeValue = text;
    return node;
  }
  createComment(text: string) {
    const node = new FakeNode(COMMENT_NODE, '#comment', this);
    node.nodeValue = text;
    return node;
  }
  /** No text is selected: the transcript reads the selection on a click, to tell a drag that selects from a click. */
  getSelection() {
    return null;
  }
  /** A copy of `node` (from any document) owned by this one. */
  importNode(node: FakeNode, deep = false) {
    return node.cloneInto(this, deep);
  }
  /** The first element in the tree with this id: Astryx reads a banner's words through its aria-labelledby. */
  getElementById(id: string): FakeNode | null {
    const find = (node: FakeNode): FakeNode | null => {
      if (node.attributes.get('id') === id) return node;
      for (const child of node.childNodes) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    };
    return find(this);
  }
}

/** Capture from the window down to the target, then bubble back up, stopping where a listener stops it. */
function dispatch(target: FakeNode, e: FakeEvent) {
  const doc = target.ownerDocument ?? (target as FakeDocument);
  const win = doc.defaultView;
  const path: (FakeNode | FakeWindow)[] = [];
  for (let n: FakeNode | null = target; n; n = n.parentNode) path.push(n);
  if (path.at(-1) === doc) path.push(win);
  e.target = target;
  e.path = path;
  win.event = e;
  try {
    for (const node of [...path].reverse().slice(0, -1)) {
      e.eventPhase = 1;
      if (!node.listeners.run(node, e, true)) return;
    }
    e.eventPhase = 2;
    if (!target.listeners.run(target, e, true)) return;
    if (!e.bubbles) return;
    e.eventPhase = 3;
    for (const node of path.slice(1)) if (!node.listeners.run(node, e, false)) return;
  } finally {
    win.event = undefined;
    e.currentTarget = null;
    e.eventPhase = 0;
  }
}

/**
 * A fake window put in place of the page's globals (window, document, the window's listeners, matchMedia and
 * animation frames) until the test file's vi.unstubAllGlobals(). Import React's client renderer and the components
 * after this: both read the window as they load.
 */
export function installFakeWindow(): FakeWindow {
  const win = new FakeWindow();
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', win.document);
  // `instanceof Element` (and Node, HTMLElement) holds for the fake tree's nodes.
  for (const name of ['Node', 'Element', 'HTMLElement']) vi.stubGlobal(name, FakeNode);
  vi.stubGlobal('addEventListener', win.addEventListener.bind(win));
  vi.stubGlobal('removeEventListener', win.removeEventListener.bind(win));
  vi.stubGlobal('matchMedia', win.matchMedia.bind(win));
  vi.stubGlobal('requestAnimationFrame', win.requestAnimationFrame.bind(win));
  vi.stubGlobal('cancelAnimationFrame', win.cancelAnimationFrame.bind(win));
  // React's act() warns unless the environment says it is a test.
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  return win;
}
