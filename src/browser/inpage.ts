/**
 * The part of quail's browser that runs inside a page: it lists what the page shows, finds the place to click, types
 * into a field, and lets an input event through only where quail meant it to go. It runs in a world of its own
 * (`quail`), so the page's scripts can't see or change it, and it is there before the first of them runs.
 *
 * `install` is sent as source text (inPageScript), so it may use nothing but its parameters and what a page has. The
 * page's own types are declared here, by the few members used, since the rest of src/ has no business with a DOM.
 */

/** One line of what a page shows, in reading order. */
export interface PageLine {
  kind: 'text' | 'heading' | 'image' | 'control' | 'frame' | 'dialog';
  /** The words, or a control's name. */
  text: string;
  /** The page's own number for a control or a frame (quail's numbers are another: see Browser). */
  id?: number;
  role?: string;
  /** What a control holds or stands on, as words: `= "Ada"`, `checked`, `disabled`. */
  states?: string[];
  value?: string;
  /** It ends above what the window shows: scrolling up brings it back. */
  above?: boolean;
}

/** What one frame shows. */
export interface PageLook {
  title: string;
  lines: PageLine[];
  /** The page has more lines than were read. */
  more: boolean;
  /** How far the page can still be scrolled down, in pixels. */
  below: number;
}

/** What quail has to know of an element before it sends input there. */
export interface ElementFacts {
  role: string;
  name: string;
  /** Which secret the field is for (see secretKind). */
  secret?: string;
  /** Clicking it opens a file chooser. */
  file?: boolean;
  /** The scheme of a link that leads out of the web (`mailto:`), which would start another app. */
  leads?: string;
  disabled?: boolean;
}

/** Where a click on an element goes, in the frame's own coordinates; `gone`, or `covered` by what is over it. */
export type Aim = { gone: true } | (ElementFacts & { x: number; y: number; covered?: string });

export type Typed =
  | { gone: true }
  | (ElementFacts & { typed: boolean; value?: string; options?: string[]; many?: boolean });

/**
 * What has the keyboard focus in a frame: an element (`id`), a frame (`frame`, its number) or nothing. `closed`: the
 * element may hide the field that really has it.
 */
export type Focus = Partial<ElementFacts> & { id?: number; frame?: number; closed?: boolean };

/** What stopped an input event: another site's frame, another element than the one meant, or a secret field. */
export type Stopped = 'site' | 'moved' | 'secret';

/** What an input event met in a frame while it was braced for one. */
export interface Landed {
  landed: boolean;
  stopped?: Stopped;
}

/** Which events a braced frame lets through: none, those on one element, or keys outside a secret field. */
export type Brace = { let: 'none' } | { let: 'click'; id: number } | { let: 'keys' };

/** What a text field says of itself, for secretKind. */
export interface FieldFacts {
  type: string;
  autocomplete: string;
  /** Its name, id, placeholder and label. */
  words: string;
  /** It shows dots for what is typed. */
  masked: boolean;
  /** It was a password field earlier: "show password" makes it a plain one. */
  wasPassword: boolean;
}

/**
 * Which secret a text field is for, or undefined. The type and the autocomplete tokens say it when the page is built
 * well; the words catch the many that aren't. A field taken for one by mistake costs the owner a few keystrokes.
 */
export function secretKind(f: FieldFacts): string | undefined {
  const tokens = f.autocomplete.toLowerCase().split(/\s+/);
  const has = (...names: string[]) => names.some((name) => tokens.includes(name));
  const words = f.words
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .toLowerCase();
  if (has('one-time-code')) return 'one-time code';
  if (has('cc-number')) return 'card number';
  if (has('cc-csc')) return 'card security code';
  if (tokens.some((token) => token.startsWith('cc-exp'))) return 'card expiry date';
  if (f.type === 'password' || f.wasPassword || f.masked || has('current-password', 'new-password')) return 'password';
  if (/\b(cvc|cvv|cvn|csc)\d?\b|\b(card|security) ?(verification )?code\b/.test(words)) return 'card security code';
  if (/\bcard ?(no|num|number)\b|\bcc ?(no|num|number)\b|\bcredit ?card\b/.test(words)) return 'card number';
  if (/\b(otp|totp|2fa|mfa)\b|\bone ?time ?(pass ?)?(code|word)\b/.test(words)) return 'one-time code';
  if (/\b(verification|authentication|authenticator|login|sign ?in|confirmation) ?code\b/.test(words))
    return 'one-time code';
  if (/\bpass ?(word|phrase|code)\b|\bpassw(or)?d\b|\bpwd\b/.test(words)) return 'password';
}

// The members of a page's objects that are used here.
interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}
interface PageNode {
  nodeType: number;
  nodeValue: string | null;
  parentNode: PageNode | null;
  childNodes: Iterable<PageNode>;
  isConnected: boolean;
  /** A shadow root's element. */
  host?: El;
}
interface El extends PageNode {
  localName: string;
  id: string;
  shadowRoot: (PageNode & { elementFromPoint(x: number, y: number): El | null; activeElement: El | null }) | null;
  innerText?: string;
  textContent: string | null;
  isContentEditable?: boolean;
  type?: string;
  value?: string;
  checked?: boolean;
  indeterminate?: boolean;
  multiple?: boolean;
  readOnly?: boolean;
  open?: boolean;
  alt?: string;
  href?: unknown;
  protocol?: string;
  labels?: Iterable<El> | null;
  control?: El | null;
  form?: unknown;
  options?: Iterable<{ text: string; value: string; selected: boolean; disabled: boolean }>;
  tabIndex: number;
  clientLeft: number;
  clientTop: number;
  clientWidth: number;
  clientHeight: number;
  scrollHeight: number;
  scrollWidth: number;
  scrollTop: number;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  closest(selector: string): El | null;
  querySelector(selector: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
  getBoundingClientRect(): Rect;
  getClientRects(): Iterable<Rect>;
  scrollIntoView(o: object): void;
  scrollBy(o: object): void;
  assignedNodes?(o: object): PageNode[];
  focus(o?: object): void;
  select?(): void;
  dispatchEvent(e: unknown): boolean;
}
interface Style {
  display: string;
  visibility: string;
  opacity: string;
  overflow: string;
  overflowY: string;
  cursor: string;
  color: string;
  fontSize: string;
  clipPath: string;
  backgroundClip: string;
  webkitTextSecurity?: string;
}
interface PageEvent {
  type: string;
  isTrusted: boolean;
  composedPath(): PageNode[];
  preventDefault(): void;
  stopImmediatePropagation(): void;
}
declare const document: PageNode & {
  title: string;
  documentElement: El | null;
  scrollingElement: El | null;
  activeElement: El | null;
  elementFromPoint(x: number, y: number): El | null;
  getElementById(id: string): El | null;
  querySelectorAll(selector: string): Iterable<El>;
  execCommand(name: string, ui: boolean, value: string): boolean;
};
declare const window: {
  innerWidth: number;
  innerHeight: number;
  scrollX: number;
  scrollY: number;
  addEventListener(type: string, listener: (e: PageEvent) => void, o: object): void;
  getComputedStyle(el: El): Style;
  getSelection(): { selectAllChildren(el: El): void } | null;
};
declare const MutationObserver: new (
  seen: (records: { target: El; oldValue: string | null }[]) => void,
) => { observe(target: PageNode, o: object): void };
declare const Event: new (type: string, o: object) => unknown;

/** How quail calls the script in a page: the name of what to do, and what it needs. */
export type InPageCall = (name: string, arg?: unknown) => unknown;

function install(secretOf: typeof secretKind): void {
  const world = globalThis as { quail?: InPageCall };
  if (world.quail) return;

  const MAX_LINES = 3000;
  const TEXT_CHARS = 400;
  const NAME_CHARS = 120;
  const MAX_OPTIONS = 20;
  const NEVER_SHOWN = new Set(['script', 'style', 'noscript', 'template', 'head', 'link', 'meta', 'object', 'embed']);
  const ROLES: Record<string, string> = {
    button: 'button',
    link: 'link',
    checkbox: 'checkbox',
    radio: 'radio button',
    switch: 'switch',
    tab: 'tab',
    menuitem: 'menu item',
    menuitemcheckbox: 'menu item',
    menuitemradio: 'menu item',
    option: 'option',
    combobox: 'combo box',
    textbox: 'text field',
    searchbox: 'search field',
    slider: 'slider',
    spinbutton: 'number field',
    treeitem: 'tree item',
  };
  const INPUTS: Record<string, string> = {
    checkbox: 'checkbox',
    radio: 'radio button',
    submit: 'button',
    button: 'button',
    reset: 'button',
    image: 'button',
    file: 'file chooser',
    range: 'slider',
    password: 'password field',
    search: 'search field',
    number: 'number field',
    color: 'color field',
    date: 'date field',
    time: 'time field',
    month: 'month field',
    week: 'week field',
    'datetime-local': 'date and time field',
  };
  /** Inputs whose value is set, since there is no text in them to type over. */
  const SET_WHOLE = new Set(['date', 'time', 'month', 'week', 'datetime-local', 'color', 'range']);
  const NOT_TYPED_INTO = new Set(['checkbox', 'radio', 'submit', 'button', 'reset', 'image', 'file', 'hidden']);
  const CONTROLS =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[contenteditable=""],[contenteditable=true],' +
    Object.keys(ROLES)
      .map((role) => `[role=${role}]`)
      .join(',');

  const numbers = new WeakMap<El, number>();
  const elements = new Map<number, WeakRef<El>>();
  let last = 0;
  const wasPassword = new WeakSet<El>();

  const isElement = (node: PageNode): node is El => node.nodeType === 1;
  const squeeze = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
  const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}…` : s);
  // biome-ignore lint/performance/useDomNodeTextContent: textContent has the words a page hides, too
  const shownText = (el: El) => el.innerText ?? '';
  const styleOf = (el: El) => window.getComputedStyle(el);
  const typeOf = (el: El) => (el.localName === 'input' ? (el.type ?? 'text').toLowerCase() : '');

  const watcher = new MutationObserver((records) => {
    for (const r of records) if (r.oldValue?.toLowerCase() === 'password') wasPassword.add(r.target);
  });
  const watch = (root: PageNode) =>
    watcher.observe(root, { subtree: true, attributes: true, attributeFilter: ['type'], attributeOldValue: true });
  watch(document);
  const watched = new WeakSet<PageNode>();

  const numberOf = (el: El): number => {
    const known = numbers.get(el);
    if (known !== undefined) return known;
    numbers.set(el, ++last);
    elements.set(last, new WeakRef(el));
    return last;
  };
  const elementOf = (id: number): El | undefined => {
    const el = elements.get(id)?.deref();
    return el?.isConnected ? el : undefined;
  };

  /** The element around a node, out of a shadow root as well. */
  const parentOf = (node: PageNode): PageNode | null => node.parentNode ?? node.host ?? null;
  const inside = (node: PageNode | null, el: El): boolean => {
    for (let at = node; at; at = parentOf(at)) if (at === el) return true;
    return false;
  };

  const childrenOf = (el: El): Iterable<PageNode> => {
    if (el.shadowRoot) {
      if (!watched.has(el.shadowRoot)) {
        watched.add(el.shadowRoot);
        watch(el.shadowRoot);
      }
      return el.shadowRoot.childNodes;
    }
    const given = el.localName === 'slot' ? el.assignedNodes?.({ flatten: true }) : undefined;
    return given?.length ? given : el.childNodes;
  };

  const editable = (el: El) =>
    el.localName === 'textarea' ||
    (el.localName === 'input' ? !NOT_TYPED_INTO.has(typeOf(el)) : !!el.isContentEditable);

  const labelText = (el: El) => squeeze([...(el.labels ?? [])].map((label) => shownText(label)).join(' '));

  const namedBy = (el: El) =>
    squeeze(
      (el.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => (id ? (document.getElementById(id)?.textContent ?? '') : ''))
        .join(' '),
    );

  const nameOf = (el: El): string => {
    const buttonValue = ['submit', 'button', 'reset'].includes(typeOf(el)) ? el.value || typeOf(el) : '';
    const words = editable(el) || el.localName === 'select' ? '' : squeeze(shownText(el));
    const picture = el.querySelector('img[alt],svg title,[aria-label]');
    const name =
      squeeze(el.getAttribute('aria-label')) ||
      namedBy(el) ||
      labelText(el) ||
      squeeze(buttonValue) ||
      words ||
      squeeze(el.getAttribute('alt')) ||
      squeeze(picture?.getAttribute('alt') ?? picture?.getAttribute('aria-label') ?? picture?.textContent) ||
      squeeze(el.getAttribute('title')) ||
      squeeze(el.getAttribute('placeholder')) ||
      squeeze(el.getAttribute('name'));
    return cut(name, NAME_CHARS);
  };

  const secret = (el: El): string | undefined => {
    if (!editable(el)) return;
    if (typeOf(el) === 'password') wasPassword.add(el);
    const attributes = ['name', 'id', 'placeholder', 'aria-label'].map((name) => el.getAttribute(name) ?? '');
    const masked = styleOf(el).webkitTextSecurity;
    return secretOf({
      type: typeOf(el),
      autocomplete: el.getAttribute('autocomplete') ?? '',
      words: [...attributes, namedBy(el), labelText(el)].join(' | '),
      masked: masked !== undefined && masked !== '' && masked !== 'none',
      wasPassword: wasPassword.has(el),
    });
  };

  /** What kind of control an element is, in words, or undefined for one that only shows something. */
  const roleOf = (el: El, style: Style): string | undefined => {
    const role = ROLES[el.getAttribute('role') ?? ''];
    if (el.localName === 'input') return typeOf(el) === 'hidden' ? undefined : (INPUTS[typeOf(el)] ?? 'text field');
    if (role) return role;
    if (el.localName === 'a') return el.hasAttribute('href') ? 'link' : undefined;
    if (el.localName === 'button') return 'button';
    if (el.localName === 'select') return 'menu';
    if (el.localName === 'textarea') return 'text field';
    if (el.localName === 'summary') return 'section';
    const parent = el.parentNode && isElement(el.parentNode) ? el.parentNode : undefined;
    if (el.isContentEditable) return parent?.isContentEditable ? undefined : 'text field';
    const pointed = style.cursor === 'pointer' && (!parent || styleOf(parent).cursor !== 'pointer');
    if (!pointed && !el.hasAttribute('onclick')) return;
    if (el.localName === 'label' && el.control && styleOf(el.control).display !== 'none') return;
    return !el.querySelector(CONTROLS) && squeeze(shownText(el)) ? 'clickable' : undefined;
  };

  const factsOf = (el: El): ElementFacts => {
    const style = styleOf(el);
    const link = el.closest('a[href]');
    const scheme = link?.protocol ?? '';
    const chooser =
      typeOf(el) === 'file' || (el.localName === 'label' && !!el.control && typeOf(el.control) === 'file');
    return {
      role: roleOf(el, style) ?? el.localName,
      name: nameOf(el),
      secret: secret(el),
      file: chooser || undefined,
      leads: scheme && !['http:', 'https:', 'javascript:', 'blob:'].includes(scheme) ? scheme : undefined,
      disabled: el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true' || undefined,
    };
  };

  const deepActive = (): El | null => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };

  const statesOf = (el: El): string[] => {
    const aria = (name: string) => el.getAttribute(`aria-${name}`);
    const box = ['checkbox', 'radio'].includes(typeOf(el));
    const on = box ? !!el.checked : aria('checked') === 'true';
    const states: string[] = [];
    if (box || aria('checked') !== null) states.push(on ? 'checked' : 'not checked');
    if (aria('selected') === 'true' || aria('pressed') === 'true' || (aria('current') ?? 'false') !== 'false')
      states.push('selected');
    if (aria('expanded') !== null) states.push(aria('expanded') === 'true' ? 'open' : 'closed');
    if (el.matches(':disabled') || aria('disabled') === 'true') states.push('disabled');
    if (el.readOnly && editable(el)) states.push('read-only');
    if (aria('invalid') === 'true') states.push('invalid');
    if (deepActive() === el) states.push('focused');
    return states;
  };

  const optionsOf = (el: El) => [...(el.options ?? [])].map((o) => cut(squeeze(o.text), NAME_CHARS));

  const heldBy = (el: El): string | undefined => {
    if (secret(el)) return el.value ? '(filled in)' : undefined;
    if (el.localName === 'select') {
      const chosen = [...(el.options ?? [])].filter((o) => o.selected).map((o) => squeeze(o.text));
      return cut(chosen.join(', '), NAME_CHARS);
    }
    if (!editable(el) && typeOf(el) !== 'range') return;
    return cut(squeeze(el.value ?? shownText(el)), NAME_CHARS) || undefined;
  };

  const controlLine = (el: El, role: string): PageLine => {
    const options = el.localName === 'select' ? optionsOf(el) : [];
    const listed = options.slice(0, MAX_OPTIONS).map((o) => JSON.stringify(o));
    const more = options.length > MAX_OPTIONS ? `, … ${options.length - MAX_OPTIONS} more` : '';
    const states = statesOf(el);
    if (listed.length) states.push(`options: ${listed.join(', ')}${more}`);
    return { kind: 'control', id: numberOf(el), role, text: nameOf(el), value: heldBy(el), states };
  };

  /** Whether an element's box is one nobody sees: cut down to a dot, or placed where no scrolling leads. */
  const outOfSight = (box: Rect, style: Style): boolean => {
    if (style.clipPath === 'inset(50%)' || style.clipPath === 'inset(100%)') return true;
    if ((box.width <= 1 || box.height <= 1) && style.overflow !== 'visible') return true;
    if (!box.width || !box.height) return false;
    const across = document.scrollingElement?.scrollWidth ?? window.innerWidth;
    const right = box.left + window.scrollX >= Math.max(across, window.innerWidth);
    return box.right + window.scrollX <= 0 || box.bottom + window.scrollY <= 0 || right;
  };

  const see = (): PageLook => {
    const lines: PageLine[] = [];
    let words = '';
    let above = false;
    const flush = () => {
      const text = squeeze(words);
      words = '';
      if (text) lines.push({ kind: 'text', text: cut(text, TEXT_CHARS), above });
    };
    const put = (line: PageLine, box: Rect) => {
      flush();
      lines.push({ ...line, above: box.bottom <= 0 });
    };
    const walked = new Set<El>();

    /** `named`: the words are a label's, which its control's line has already. */
    const walk = (el: El, named = false): void => {
      if (lines.length >= MAX_LINES || NEVER_SHOWN.has(el.localName) || walked.has(el)) return;
      const style = styleOf(el);
      if (style.display === 'none') return;
      const box = el.getBoundingClientRect();
      const ticked = ['checkbox', 'radio'].includes(typeOf(el));
      if (!ticked && (style.opacity === '0' || outOfSight(box, style))) return;
      const seen = style.visibility === 'visible';
      if (el.localName === 'iframe' || el.localName === 'frame') {
        if (seen && box.width > 4 && box.height > 4) put({ kind: 'frame', text: '', id: numberOf(el) }, box);
        return;
      }
      const role = seen ? roleOf(el, style) : undefined;
      if (role) {
        put(controlLine(el, role), box);
        if (!el.querySelector(CONTROLS) || el.localName === 'select') return;
      }
      if (seen && el.localName === 'img') {
        const alt = squeeze(el.getAttribute('alt'));
        if (alt) put({ kind: 'image', text: cut(alt, NAME_CHARS) }, box);
        return;
      }
      if (el.localName === 'svg' || el.localName === 'canvas') return;
      const heading = /^h[1-6]$/.test(el.localName) && !el.querySelector(CONTROLS);
      if (seen && heading) {
        const text = squeeze(shownText(el));
        if (text) put({ kind: 'heading', text: cut(text, TEXT_CHARS) }, box);
        return;
      }
      const block = !style.display.startsWith('inline') && style.display !== 'contents';
      const faint = /, 0\)$/.test(style.color) && style.color.startsWith('rgba') && style.backgroundClip !== 'text';
      const readable = seen && !faint && style.fontSize !== '0px';
      const label = named || (el.localName === 'label' && !!el.control && styleOf(el.control).display !== 'none');
      if (block || el.localName === 'br') flush();
      for (const child of childrenOf(el)) {
        if (isElement(child)) walk(child, label);
        else if (child.nodeType === 3 && readable && !role && !label) {
          if (!words) above = box.bottom <= 0;
          words += child.nodeValue ?? '';
        }
      }
      if (block) flush();
    };

    const root = document.documentElement;
    if (root) {
      const modals = [...document.querySelectorAll('dialog[open],[aria-modal=true]')].filter(
        (el) =>
          (el.localName !== 'dialog' || el.matches(':modal')) && el.getClientRects()[Symbol.iterator]().next().value,
      );
      for (const modal of modals) {
        lines.push({
          kind: 'dialog',
          text: cut(squeeze(modal.getAttribute('aria-label') ?? namedBy(modal)), NAME_CHARS),
        });
        walk(modal);
        flush();
        walked.add(modal);
      }
      walk(root);
      flush();
    }
    const page = document.scrollingElement;
    const below = page ? Math.max(0, page.scrollHeight - window.innerHeight - window.scrollY) : 0;
    return { title: squeeze(document.title), lines, more: lines.length >= MAX_LINES, below: Math.round(below) };
  };

  const deepHit = (x: number, y: number): El | null => {
    let hit = document.elementFromPoint(x, y);
    for (let next = hit?.shadowRoot?.elementFromPoint(x, y); next && next !== hit; ) {
      hit = next;
      next = hit.shadowRoot?.elementFromPoint(x, y);
    }
    return hit;
  };

  /** Whether a click on `hit` is one on `el`: on it, in it, or on the label that belongs to it. */
  const countsAs = (hit: PageNode | null, el: El): boolean => {
    if (inside(hit, el)) return true;
    for (let at = hit; at; at = parentOf(at)) if (isElement(at) && at.localName === 'label') return at.control === el;
    return false;
  };

  const pointsIn = (el: El): [number, number][] => {
    const boxes = [...el.getClientRects()].filter((b) => b.width >= 1 && b.height >= 1);
    return (boxes.length ? boxes : [el.getBoundingClientRect()]).slice(0, 3).flatMap((b): [number, number][] => {
      const [left, right] = [Math.max(b.left, 0), Math.min(b.right, window.innerWidth)];
      const [top, bottom] = [Math.max(b.top, 0), Math.min(b.bottom, window.innerHeight)];
      return [0.5, 0.2, 0.8].map((part) => [left + (right - left) * part, top + (bottom - top) * part]);
    });
  };

  const centred = { block: 'center', inline: 'center', behavior: 'instant' };

  const aim = (id: number): Aim => {
    const el = elementOf(id);
    if (!el) return { gone: true };
    const box = el.getBoundingClientRect();
    const inView = box.top >= 0 && box.bottom <= window.innerHeight && box.left >= 0 && box.right <= window.innerWidth;
    if (!inView) el.scrollIntoView(centred);
    const points = pointsIn(el);
    const clear = points.find(([x, y]) => countsAs(deepHit(x, y), el));
    const [x, y] = clear ?? points[0];
    const over = clear ? null : deepHit(x, y);
    const covered = clear ? undefined : over ? `${over.localName} ${JSON.stringify(nameOf(over))}` : 'nothing to click';
    return { ...factsOf(el), x, y, covered };
  };

  const change = (el: El) => {
    el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  const choose = (el: El, text: string): Typed => {
    const facts = factsOf(el);
    const wanted = squeeze(text).toLowerCase();
    const options = [...(el.options ?? [])].filter((o) => !o.disabled);
    const word = (o: { text: string }) => squeeze(o.text).toLowerCase();
    const near = options.filter((o) => word(o).includes(wanted));
    const found =
      options.find((o) => word(o) === wanted || o.value.toLowerCase() === wanted) ?? (near.length === 1 && near[0]);
    if (!found) return { ...facts, typed: false, options: optionsOf(el).slice(0, MAX_OPTIONS) };
    found.selected = true;
    change(el);
    return { ...facts, typed: true, value: squeeze(found.text) };
  };

  /** Puts `text` in a field in place of what it holds. The check and the typing are one step no script gets between. */
  const type = ({ id, text }: { id: number; text: string }): Typed => {
    const el = elementOf(id);
    if (!el) return { gone: true };
    if (el.localName === 'select') return el.matches(':disabled') ? { ...factsOf(el), typed: false } : choose(el, text);
    if (!editable(el) || el.matches(':disabled') || el.readOnly) return { ...factsOf(el), typed: false };
    if (secret(el)) return { ...factsOf(el), typed: false };
    el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    el.focus();
    // What the page did as it got the focus counts too: another field, or this one turned into a password's.
    if (secret(el) || !inside(deepActive(), el)) return { ...factsOf(el), typed: false };
    if (SET_WHOLE.has(typeOf(el))) {
      el.value = text;
      change(el);
      return { ...factsOf(el), typed: el.value !== '', value: el.value };
    }
    if (el.select) el.select();
    else window.getSelection()?.selectAllChildren(el);
    document.execCommand('insertText', false, text);
    const facts = factsOf(el);
    return { ...facts, typed: true, value: facts.secret ? undefined : cut(el.value ?? shownText(el), TEXT_CHARS) };
  };

  const focused = (): Focus => {
    const el = deepActive();
    if (!el || el.localName === 'body' || el.localName === 'html') return {};
    if (el.localName === 'iframe' || el.localName === 'frame') return { frame: numberOf(el) };
    // An element that hides its inside (a closed shadow root) has the focus for whatever is in there.
    const plain = editable(el) || el.matches(CONTROLS) || !!el.shadowRoot;
    return { ...factsOf(el), id: numberOf(el), closed: !plain || undefined };
  };

  const scroll = ({ id, dy }: { id?: number; dy: number }): { moved: boolean } => {
    const scrolls = (el: El) => el.scrollHeight > el.clientHeight + 4 && /auto|scroll/.test(styleOf(el).overflowY);
    const page = document.scrollingElement;
    let target: El | undefined;
    for (let at: PageNode | null = id === undefined ? null : (elementOf(id) ?? null); at && !target; at = parentOf(at))
      if (isElement(at) && scrolls(at)) target = at;
    if (!target && page && page.scrollHeight > window.innerHeight + 4) target = page;
    if (!target) {
      const size = (el: El) => el.clientWidth * el.clientHeight;
      target = [...document.querySelectorAll('*')].filter(scrolls).sort((a, b) => size(b) - size(a))[0];
    }
    if (!target) return { moved: false };
    const was = target.scrollTop;
    const step = Math.abs(dy) === 1 ? dy * Math.round(Math.min(target.clientHeight, window.innerHeight) * 0.85) : dy;
    target.scrollBy({ top: step, behavior: 'instant' });
    return { moved: target.scrollTop !== was };
  };

  /** Where a frame's own content starts in this one, once it is in view. */
  const frameBox = ({ id, show }: { id: number; show?: boolean }) => {
    const el = elementOf(id);
    if (!el) return;
    if (show) el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
    const box = el.getBoundingClientRect();
    return {
      x: box.left + el.clientLeft,
      y: box.top + el.clientTop,
      height: window.innerHeight,
      width: window.innerWidth,
    };
  };

  const over = ({ id, x, y }: { id: number; x: number; y: number }): boolean => {
    const el = elementOf(id);
    return !!el && deepHit(x, y) === el;
  };

  let braced: Brace | undefined;
  let met: Landed = { landed: false };

  const judge = (e: PageEvent, brace: Brace): Stopped | undefined => {
    if (brace.let === 'none') return 'site';
    if (brace.let === 'keys') {
      const el = deepActive();
      return el && secret(el) ? 'secret' : undefined;
    }
    // Once the press has landed, the page may put another element under the pointer for the release.
    if (met.landed) return;
    const el = elementOf(brace.id);
    return el && countsAs(e.composedPath()[0], el) ? undefined : 'moved';
  };
  const guard = (e: PageEvent) => {
    if (!braced || !e.isTrusted) return;
    const why = judge(e, braced);
    if (!why) {
      met.landed = true;
      return;
    }
    met.stopped ??= why;
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const INPUT = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'];
  for (const name of [...INPUT, 'keydown', 'keypress', 'keyup', 'beforeinput'])
    window.addEventListener(name, guard, { capture: true });

  const calls: Record<string, (arg: never) => unknown> = {
    see,
    aim,
    type,
    focused,
    scroll,
    frameBox,
    over,
    element: (id: number) => elementOf(id),
    facts: (id: number) => {
      const el = elementOf(id);
      return el && factsOf(el);
    },
    brace: (to: Brace) => {
      braced = to;
      met = { landed: false };
    },
    unbrace: () => {
      braced = undefined;
      return met;
    },
  };
  world.quail = (name, arg) => calls[name](arg as never);
}

/**
 * The script as Chrome gets it, for every document before the page's own scripts. A build that keeps function names
 * wraps functions in a helper of its own (`__name`), which a page doesn't have.
 */
export const inPageScript = (): string => `(() => { const __name = (f) => f; (${install})(${secretKind}); })()`;
