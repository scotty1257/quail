import { type InPageCall, inPageScript, TOLD, type Told } from '../src/browser/inpage';

/**
 * A page small enough to be made by hand, for quail's in-page script (src/browser/inpage.ts): elements with boxes and
 * styles as a test gives them, the focus, and input events. It lays nothing out and knows only the selectors that the
 * script uses. What a real page does is tried in the real Chrome (test/browser-live.test.ts).
 */

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a test says of an element, beside its attributes. */
interface Given {
  box?: Box;
  css?: Record<string, string>;
  value?: string;
  /** What the page does as the element gets the focus. */
  onfocus?: () => void;
  scrollHeight?: number;
}

const STYLE = {
  display: 'block',
  visibility: 'visible',
  opacity: '1',
  overflow: 'visible',
  overflowY: 'visible',
  cursor: 'auto',
  color: 'rgb(0, 0, 0)',
  fontSize: '16px',
  clipPath: 'none',
  backgroundClip: 'border-box',
  webkitTextSecurity: 'none',
};

export class FakeText {
  readonly nodeType = 3;
  readonly childNodes = [];
  parentNode: FakeElement | null = null;
  constructor(readonly nodeValue: string) {}
}

const wordsIn = (el: FakeElement): string =>
  el.childNodes.map((n) => (n instanceof FakeElement ? wordsIn(n) : n.nodeValue)).join('');

export class FakeElement {
  readonly nodeType = 1;
  readonly nodeValue = null;
  readonly shadowRoot = null;
  parentNode: FakeElement | null = null;
  childNodes: (FakeElement | FakeText)[] = [];
  isConnected = true;
  scrollTop = 0;
  value?: string;
  /** Its own style, which the script sets to hide a field: name to value. */
  own = new Map<string, string>();
  readonly style = {
    getPropertyValue: (name: string) => this.own.get(name) ?? '',
    getPropertyPriority: () => '',
    setProperty: (name: string, value: string) => void (value ? this.own.set(name, value) : this.own.delete(name)),
  };

  constructor(
    readonly page: HandmadePage,
    readonly localName: string,
    readonly attributes: Record<string, string>,
    readonly given: Given,
  ) {
    if (['input', 'textarea'].includes(localName)) this.value = given.value ?? '';
  }

  get type() {
    return this.attributes.type ?? 'text';
  }
  get maxLength() {
    return Number(this.attributes.maxlength ?? -1);
  }
  get inputMode() {
    return this.attributes.inputmode ?? '';
  }
  get innerText(): string {
    return wordsIn(this);
  }
  get textContent(): string {
    return wordsIn(this);
  }
  get clientWidth() {
    return this.box.width;
  }
  get clientHeight() {
    return this.box.height;
  }
  get offsetWidth() {
    return Number(this.attributes.width ?? this.box.width);
  }
  get offsetHeight() {
    return Number(this.attributes.height ?? this.box.height);
  }
  get scrollHeight() {
    return this.given.scrollHeight ?? this.box.height;
  }
  get box(): Box {
    return this.given.box ?? { x: 0, y: 0, width: 100, height: 20 };
  }

  getAttribute = (name: string) => this.attributes[name] ?? null;
  hasAttribute = (name: string) => name in this.attributes;
  getBoundingClientRect() {
    const { x, y, width, height } = this.box;
    return { left: x, top: y, right: x + width, bottom: y + height, width, height };
  }
  getClientRects = () => [this.getBoundingClientRect()];
  scrollIntoView() {}
  scrollBy({ top }: { top: number }) {
    this.scrollTop = Math.max(0, Math.min(this.scrollTop + top, this.scrollHeight - this.clientHeight));
  }
  focus() {
    this.page.active = this;
    this.given.onfocus?.();
  }
  select() {}
  dispatchEvent = () => true;

  /** The selectors the script uses: a tag, attributes, :not([type=hidden]) and :disabled, any of them by commas. */
  matches(selector: string): boolean {
    return selector.split(',').some((one) => {
      const [, tag, rest] = /^([a-z]*)(.*)$/.exec(one.split(' ').at(-1) ?? '') ?? [];
      if (tag && tag !== this.localName) return false;
      return (rest.match(/:not\([^)]*\)|:[a-z]+|\[[^\]]*\]|\*/g) ?? []).every((part) => {
        if (part === '*') return true;
        if (part.startsWith(':not')) return !this.matches(part.slice(5, -1));
        if (part === ':disabled') return this.hasAttribute('disabled');
        if (part.startsWith(':')) return false;
        const [name, value] = part.slice(1, -1).split('=');
        return this.hasAttribute(name) && (value === undefined || this.attributes[name] === value.replace(/"/g, ''));
      });
    });
  }
  closest(selector: string): FakeElement | null {
    return this.matches(selector) ? this : (this.parentNode?.closest(selector) ?? null);
  }
  querySelectorAll(selector: string): FakeElement[] {
    const inner = this.childNodes.filter((n) => n instanceof FakeElement);
    return inner.flatMap((n) => [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)]);
  }
  querySelector = (selector: string) => this.querySelectorAll(selector)[0] ?? null;

  add(...nodes: (FakeElement | string)[]): this {
    for (const node of nodes) {
      const child = typeof node === 'string' ? new FakeText(node) : node;
      child.parentNode = this;
      this.childNodes.push(child);
    }
    return this;
  }
}

export interface FakeEvent {
  type: string;
  isTrusted: boolean;
  key?: string;
  composedPath(): FakeElement[];
  preventDefault(): void;
  stopImmediatePropagation(): void;
}

export class HandmadePage {
  active: FakeElement | null = null;
  readonly told: Told[] = [];
  readonly root = new FakeElement(this, 'html', {}, { box: { x: 0, y: 0, width: 800, height: 600 } });
  readonly body = new FakeElement(this, 'body', {}, { box: { x: 0, y: 0, width: 800, height: 600 } });
  private listeners = new Map<string, ((e: FakeEvent) => void)[]>();
  /** Who hears that the document has another content. */
  private written: (() => void)[] = [];
  private world: { quail?: InPageCall; [TOLD]: (what: string) => void };

  /** A page with these elements, in which quail's script has just started. `make` gets the page to make them with. */
  constructor(make: (el: HandmadePage['el']) => (FakeElement | string)[] = () => []) {
    this.world = { [TOLD]: (what) => void this.told.push(JSON.parse(what)) };
    this.root.add(this.body);
    this.body.add(...make(this.el));
    const page = this;
    const document = {
      nodeType: 9,
      title: 'Page',
      documentElement: this.root,
      scrollingElement: this.root,
      get activeElement() {
        return page.active ?? page.body;
      },
      elementFromPoint: (x: number, y: number) => page.at(x, y),
      getElementById: (id: string) => page.root.querySelectorAll('*').find((e) => e.attributes.id === id) ?? null,
      querySelectorAll: (selector: string) => page.root.querySelectorAll(selector),
      execCommand(_: string, __: boolean, text: string) {
        if (page.active) page.active.value = text;
        return true;
      },
    };
    const window = {
      innerWidth: 800,
      innerHeight: 600,
      scrollX: 0,
      scrollY: 0,
      origin: 'https://example.com',
      location: { href: 'https://example.com/page' },
      addEventListener: (type: string, listener: (e: FakeEvent) => void) =>
        void this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]),
      dispatchEvent: (e: { type: string }) => this.dispatch(e as FakeEvent),
      requestAnimationFrame: (drawn: () => void) => void setTimeout(drawn, 0),
      getComputedStyle: (el: FakeElement) => ({
        ...STYLE,
        ...el.given.css,
        ...(el.own.has('-webkit-text-security') && { webkitTextSecurity: el.own.get('-webkit-text-security') }),
        ...(el.own.has('opacity') && { opacity: el.own.get('opacity') }),
      }),
      getSelection: () => null,
    };
    const { written } = this;
    class Observer {
      constructor(private seen: (records: object[]) => void) {}
      observe(target: object, { childList }: { childList?: boolean }) {
        if (target === document && childList) written.push(() => this.seen([]));
      }
    }
    class PlainEvent {
      isTrusted = false;
      constructor(readonly type: string) {}
    }
    const names = ['globalThis', 'document', 'window', 'MutationObserver', 'Event'];
    new Function(...names, inPageScript())(this.world, document, window, Observer, PlainEvent);
  }

  readonly el = (name: string, attributes: Record<string, string> = {}, given: Given = {}) =>
    new FakeElement(this, name, attributes, given);

  /** Calls quail's script, as quail does. */
  call<T>(name: string, arg?: unknown): T {
    return this.world.quail?.(name, arg) as T;
  }

  /** The page's number for the control whose line has these words. */
  numberOf(words: string): number {
    const { lines } = this.call<{ lines: { id?: number; text: string }[] }>('see');
    const id = lines.find((l) => l.id !== undefined && l.text.includes(words))?.id;
    if (id === undefined) throw new Error(`no control with ${words}`);
    return id;
  }

  /** An input event at an element, with its key if it is one's; whether it got through to the page. */
  input(type: string, at: FakeElement, isTrusted = true, key?: string): boolean {
    let through = true;
    const path: FakeElement[] = [];
    for (let e: FakeElement | null = at; e; e = e.parentNode) path.push(e);
    const stop = () => {
      through = false;
    };
    const e = { type, isTrusted, key, composedPath: () => path, preventDefault() {}, stopImmediatePropagation: stop };
    this.dispatch(e);
    return through;
  }

  /** What `document.open()` does to a window: every listener goes. */
  openAnew(): void {
    this.listeners.clear();
  }

  /** What `document.write()` does after that: the document has another content. */
  writes(): void {
    for (const seen of this.written) seen();
  }

  private dispatch(e: FakeEvent): boolean {
    for (const listener of this.listeners.get(e.type) ?? []) listener(e);
    return true;
  }

  /** The last element whose box has the point: the one on top. */
  private at(x: number, y: number): FakeElement | null {
    const has = ({ box }: FakeElement) => x >= box.x && x <= box.x + box.width && y >= box.y && y <= box.y + box.height;
    return this.root.querySelectorAll('*').findLast(has) ?? null;
  }
}
