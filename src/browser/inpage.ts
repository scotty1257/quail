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

/** What lies over an element: a control with its name, or only `{}` for what quail has no word for. */
export type Cover = Partial<Pick<ElementFacts, 'role' | 'name'>>;

/** Where a click on an element goes, in the frame's own coordinates; `gone`, or `covered` by what is over it. */
export type Aim = { gone: true } | (ElementFacts & { x: number; y: number; covered?: Cover });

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

/**
 * What the owner's hand says of a sign-in: they `typed` something, which may have been a name or a password, or used a
 * document with a field to `signIn` with, or a control that says it does that. Neither for any other click or key, such
 * as one that closes a cookie banner, ticks a captcha or looks something up. A search box that doesn't call itself
 * one counts as any field does.
 */
export type HandUse = 'typed' | 'signIn';

/**
 * What the script reports by itself, through a binding that only quail's world has (TOLD), so that it is out before a
 * click makes the document go away: an input event that quail let through or stopped, and the first one in a document
 * that quail didn't send, which is the owner's own `hand`, with the address it was in. That one is told again when a
 * later one says more (`as`).
 */
export type Told = { landed: true } | { stopped: Stopped } | { hand: string; as?: HandUse };

/** The name of the binding the script reports through. */
export const TOLD = 'quailTold';

/**
 * Which events a braced document lets through: none, those on one element, or keys outside a secret field, as long as
 * the focus is still in element `id`.
 */
export type Brace = { let: 'none' } | { let: 'click'; id: number } | { let: 'keys'; id?: number };

/**
 * How well a document is braced. `late`: it was opened anew by a script (`document.open`), which takes quail's listeners
 * away. They are back, but one that the page added since is asked before them (see Tab.hearsFirst).
 */
export interface Braced {
  late: boolean;
}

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
  /** How many characters it takes at most, for a field that says it takes digits only and how many. */
  digits?: number;
}

/**
 * Which secret a text field is for, or undefined. The type and the autocomplete tokens say it when the page is built
 * well; the words catch the many that aren't, in English and the big European languages. A field taken for one by
 * mistake costs the owner a few keystrokes; one that is missed gets a secret typed by a model or shown to it.
 */
export function secretKind(f: FieldFacts): string | undefined {
  const tokens = f.autocomplete.toLowerCase().split(/\s+/);
  const has = (...names: string[]) => names.some((name) => tokens.includes(name));
  if (has('one-time-code')) return 'one-time code';
  if (has('cc-number')) return 'card number';
  if (has('cc-csc')) return 'card security code';
  if (tokens.some((token) => token.startsWith('cc-exp'))) return 'card expiry date';
  if (f.type === 'password' || f.wasPassword || f.masked || has('current-password', 'new-password')) return 'password';

  // `authCode`, `sms_code` and "Bestätigungscode" as plain words, without the codes that are no secret.
  const words = f.words
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .replace(/ß/g, 'ss')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\b(code postal|codigo postal|codice postale|pin location|(map|location) pin)\b/g, ' ')
    .replace(/\bpass ?word (reset|recovery) e ?mail\b|\b(reset|recover) pass ?word e ?mail\b/g, ' ')
    .replace(
      /\b(zip|postal|post|area|country|dial(ling)?|discount|promo(tion(al)?)?|coupon|voucher|gift( card)?|product|item|sort|currency|referral|invit(e|ation)|store|branch|colou?r|source|status|error|qr|reference|booking|tracking) ?code\b/g,
      ' ',
    );
  const any = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(words));

  const cardCode = [
    /\b(cvc|cvv|cvn|csc)\d?\b/,
    /\b(card|security) ?(verification )?code\b|\bcard verification\b/,
    /pruf(nummer|ziffer)\b|\bsicherheitscode\b|\bcryptogramme\b|\b(beveiligings|veiligheids)code\b/,
    /\b(code|codigo|codice) (de |di )?(securite|seguridad|seguranca|sicurezza)\b|\bkod (zabezpieczajacy|bezpieczenstwa)\b/,
  ];
  if (any(cardCode)) return 'card security code';

  const cardNumber = [
    /\b(card|cc) ?(no|num|number)\b|\b(credit|debit) ?card\b/,
    /\b(kredit|bank)?karten ?(nummer|nr)\b|\bkreditkarte\b|\b(credit|bank)?(card|kaart) ?nummer\b/,
    /\b(numero|n) (de |do |della |di )?(la )?(carte|tarjeta|carta|cartao)\b|\bnumer karty\b|(^| )номер карты( |$)/,
    /\bcarte (bancaire|de credit)\b|\btarjeta de (credito|debito)\b|\bcarta di (credito|debito)\b|\bcartao de (credito|debito)\b/,
  ];
  if (any(cardNumber)) return 'card number';

  const oneTime = [
    /\b(otp|totp|2fa|mfa|otc)\b|\b(m|sms|mobile|push|photo|chip) ?tan\b|\bone ?time ?(pass ?)?(code|word|pin)\b/,
    /\b(verification|verify|authentication|authenticator|auth|login|log ?in|sign ?in|confirm(ation)?|activation|access|recovery|backup|sms|text|email|temporary|two ?factor|2 ?step|device|pin) ?(code|token|pin)\b/,
    /\b(\d+|four|six|eight) ?(digits?|characters?) (\w+ ){0,2}(code|token|pin)\b|\bpin\b/,
    /\b(bestatigungs|verifizierungs|einmal|anmelde|zugangs|wiederherstellungs|freischalt|sms ?)(code|passwort|kennwort)\b/,
    /\bcode (\w+ )?eingeben\b|\b\d+ ?stellige\w* (\w+ )?(code|pin|zahl)\b/,
    /\bcode (de |d )?(verification|validation|confirmation|connexion|acces|recuperation|usage unique|a usage unique|recu)\b/,
    /\b(codigo|clave|codice) (de |di |d )?(un solo uso|uso unico|verificacion|confirmacion|acceso|recuperacion|verificacao|confirmacao|acesso|recuperacao|verifica|conferma|accesso|recupero|monouso|sms|otp)\b/,
    /\b(codigo|codice|code|kod|pin) (\w+ ){0,4}(digitos|cifras|cifre|chiffres|cijfers|cyfr\w*)\b/,
    /\b(verificatie|bevestigings|herstel|inlog|toegangs)code\b|\beenmalige? code\b/,
    /\bkod (\w+ )?(sms|weryfikacyjny|potwierdzajacy|jednorazowy|dostepu)\b|(^| )код (подтверждения|из (смс|sms))( |$)/,
  ];
  if (any(oneTime)) return 'one-time code';
  // In a field of one line only: a larger one that asks for "your code" is an editor.
  const asked = [/\b(enter|type|your) (\w+ ){0,2}code\b/, /\bcode (\w+ ){0,4}(sent|texted|emailed|app)\b/, /\btan\b/];
  if (f.type && any(asked)) return 'one-time code';

  const password = [
    /\bpass ?(word|phrase|code)\b|\bpassw(or)?d\b|\bpwd\b|\bpasscode\b/,
    /\b\w*(passwort|kennwort)\b|\bmot de passe\b|\bmdp\b|\bcontrasena\b|(?<!\bpalabras? )\bclave\b|\bsenha\b/,
    /\bpalavra passe\b|\bparola d ordine\b|\bwachtwoord\b|\bhaslo\b|\bheslo\b|\blosenord\b|\bpassord\b/,
    /\b(adgangskode|kodeord|salasana|jelszo|sifre)\b|(^| )пароль( |$)/,
  ];
  if (any(password)) return 'password';

  // One box for each digit of a code, or a short field for digits that is called a code and nothing more.
  if (f.digits === 1) return 'one-time code';
  if (
    f.digits !== undefined &&
    f.digits <= 8 &&
    /\b(code|codigo|codice|kod|kode|token|tan)\b|(^| )код( |$)/.test(words)
  )
    return 'one-time code';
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
  shadowRoot:
    | (PageNode & {
        elementFromPoint(x: number, y: number): El | null;
        activeElement: El | null;
        querySelectorAll(selector: string): Iterable<El>;
      })
    | null;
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
  offsetWidth?: number;
  offsetHeight?: number;
  scrollHeight: number;
  scrollWidth: number;
  scrollTop: number;
  maxLength?: number;
  inputMode?: string;
  style: {
    getPropertyValue(name: string): string;
    getPropertyPriority(name: string): string;
    setProperty(name: string, value: string, priority: string): void;
  };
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
  /** Of a key: the character it stands for, or its name. */
  key?: string;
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
  origin: string;
  location: { href: string };
  addEventListener(type: string, listener: (e: PageEvent) => void, o: object): void;
  dispatchEvent(e: unknown): boolean;
  requestAnimationFrame(drawn: () => void): void;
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
  const world = globalThis as { quail?: InPageCall; quailTold?: (what: string) => void };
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

  /** Watches a part of the page with a shadow root of its own, which a watch on the document doesn't reach into. */
  const watchPart = (root: PageNode) => {
    if (watched.has(root)) return;
    watched.add(root);
    watch(root);
  };

  const childrenOf = (el: El): Iterable<PageNode> => {
    if (el.shadowRoot) {
      watchPart(el.shadowRoot);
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

  /** How many digits a field takes, when it takes nothing else (see FieldFacts.digits). */
  const digitsOf = (el: El): number | undefined => {
    const pattern = /^\^?(?:\\d|\[0-9\])(?:\{(?:\d+,)?(\d+)\}|([*+]))?\$?$/.exec(el.getAttribute('pattern') ?? '');
    const numeric = ['tel', 'number'].includes(typeOf(el)) || /^(numeric|decimal|tel)$/.test(el.inputMode ?? '');
    if (!numeric && !pattern) return;
    if (el.maxLength !== undefined && el.maxLength > 0) return el.maxLength;
    return pattern && !pattern[2] ? Number(pattern[1] ?? 1) : undefined;
  };

  const secret = (el: El): string | undefined => {
    if (!editable(el)) return;
    if (typeOf(el) === 'password') wasPassword.add(el);
    const attributes = ['name', 'id', 'placeholder', 'aria-label'].map((name) => el.getAttribute(name) ?? '');
    const masked = styleOf(el).webkitTextSecurity;
    return secretOf({
      type: typeOf(el),
      digits: digitsOf(el),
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
    const scheme = el.closest('a[href]')?.protocol ?? '';
    const chooser =
      typeOf(el) === 'file' || (el.localName === 'label' && !!el.control && typeOf(el.control) === 'file');
    return {
      // Never the tag's name: a page makes those up, spaces and all, and a role stands outside the quotes.
      role: roleOf(el, style) ?? 'element',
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

  /**
   * How much of an element shows through those around it and itself: below this, nobody reads it. White words on white
   * and words behind a picture stay in: what lies under a text can't be told cheaply, and a guess would lose real ones.
   */
  const FAINT = 0.1;
  /** The size of letters that nobody reads, in pixels. */
  const TINY = 2;

  /** Whether an element is drawn at a tenth of its size or less (`scale(0)`, turned on its edge). */
  const shrunk = (el: El, box: Rect): boolean => {
    const { offsetWidth: width = 0, offsetHeight: height = 0 } = el;
    return (width > 20 && box.width <= width * 0.1) || (height > 20 && box.height <= height * 0.1);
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

    /** `named`: the words are a label's, which its control's line has already. `shows`: how much shows of what is around. */
    const walk = (el: El, named = false, shows = 1): void => {
      if (lines.length >= MAX_LINES || NEVER_SHOWN.has(el.localName) || walked.has(el)) return;
      const style = styleOf(el);
      if (style.display === 'none') return;
      const box = el.getBoundingClientRect();
      const ticked = ['checkbox', 'radio'].includes(typeOf(el));
      const opacity = shows * Number.parseFloat(style.opacity || '1');
      if (!ticked && (opacity < FAINT || shrunk(el, box) || outOfSight(box, style))) return;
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
      const tiny = Number.parseFloat(style.fontSize) <= TINY;
      const heading = /^h[1-6]$/.test(el.localName) && !el.querySelector(CONTROLS) && !tiny;
      if (seen && heading) {
        const text = squeeze(shownText(el));
        if (text) put({ kind: 'heading', text: cut(text, TEXT_CHARS) }, box);
        return;
      }
      const block = !style.display.startsWith('inline') && style.display !== 'contents';
      const faint = /, 0\)$/.test(style.color) && style.color.startsWith('rgba') && style.backgroundClip !== 'text';
      const readable = seen && !faint && !tiny;
      const label = named || (el.localName === 'label' && !!el.control && styleOf(el.control).display !== 'none');
      if (block || el.localName === 'br') flush();
      for (const child of childrenOf(el)) {
        if (isElement(child)) walk(child, label, opacity);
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
    const covered = clear ? undefined : over ? { role: roleOf(over, styleOf(over)), name: nameOf(over) } : {};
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

  /** quail is typing: the events that brings about are its own, and no hand's. */
  let typing = false;
  const type = (what: { id: number; text: string }): Typed => {
    typing = true;
    try {
      return typeInto(what);
    } finally {
      typing = false;
    }
  };

  /** Puts `text` in a field in place of what it holds. The check and the typing are one step no script gets between. */
  const typeInto = ({ id, text }: { id: number; text: string }): Typed => {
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

  /**
   * Scrolls by most of a page, and never by a distance the model names: the page sees how far it went, so a number would
   * be a way to tell it something.
   */
  const scroll = ({ id, up }: { id?: number; up?: boolean }): { moved: boolean } => {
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
    const step = Math.round(Math.min(target.clientHeight, window.innerHeight) * 0.85);
    target.scrollBy({ top: up ? -step : step, behavior: 'instant' });
    return { moved: target.scrollTop !== was };
  };

  /** Scrolls the page itself so far that a part of a tall frame in it shows, which a click there needs. */
  const bring = (by: number) => document.scrollingElement?.scrollBy({ top: by, behavior: 'instant' });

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

  /** The fields for a secret that hold something, in this document and in what its elements show of their inside. */
  const secretsHeld = (): El[] => {
    const found: El[] = [];
    for (const el of everyElement(document))
      if (editable(el) && secret(el) && (el.value ?? shownText(el))) found.push(el);
    return found;
  };
  /** How a field is hidden: as dots, or whole where its parts are drawn by the browser (a month), which has no dots. */
  const hiding = (el: El): [name: string, value: string] =>
    SET_WHOLE.has(typeOf(el)) ? ['opacity', '0'] : ['-webkit-text-security', 'disc'];
  const isHidden = (el: El) => {
    const style = styleOf(el);
    return SET_WHOLE.has(typeOf(el)) ? style.opacity === '0' : style.webkitTextSecurity === 'disc';
  };
  /** The fields hidden for a picture, with what their own style said before. */
  const hidden = new Map<El, [value: string, priority: string]>();

  /** Hides what the owner typed into fields for a secret; whether they are drawn that way by now. */
  const hide = async (): Promise<boolean> => {
    for (const el of secretsHeld()) {
      if (hidden.has(el)) continue;
      const [name, value] = hiding(el);
      hidden.set(el, [el.style.getPropertyValue(name), el.style.getPropertyPriority(name)]);
      el.style.setProperty(name, value, 'important');
    }
    if (!hidden.size) return true;
    const drawn = new Promise<boolean>((done) => {
      window.requestAnimationFrame(() => window.requestAnimationFrame(() => done(true)));
    });
    const late = new Promise<boolean>((done) => {
      setTimeout(() => done(false), 1000);
    });
    return (await Promise.race([drawn, late])) && [...hidden.keys()].every(isHidden);
  };

  /** Shows the fields again; whether every one that holds a secret now was hidden until this moment. */
  const unhide = (): boolean => {
    const all = secretsHeld().every((el) => hidden.has(el) && isHidden(el));
    for (const [el, [value, priority]] of hidden) el.style.setProperty(hiding(el)[0], value, priority);
    hidden.clear();
    return all;
  };

  /** Every element of a document or of a part with a shadow root, and of the open parts in it. */
  function* everyElement(root: { querySelectorAll(selector: string): Iterable<El> }): Generator<El> {
    for (const el of root.querySelectorAll('*')) {
      yield el;
      if (el.shadowRoot) yield* everyElement(el.shadowRoot);
    }
  }

  const SIGN_IN_WORDS =
    /\b(user ?(name|id)?|login|log ?in|identifier|benutzer ?name|nutzername|usuario|utente|identifiant)\b/;
  /** Whether a field is one to sign in with: for a password, a code, a user name or a passkey. */
  const isSignInField = (el: El): boolean => {
    if (el.localName !== 'input' || !editable(el)) return false;
    if (/\b(username|webauthn)\b/.test((el.getAttribute('autocomplete') ?? '').toLowerCase())) return true;
    const kind = secret(el);
    if (kind || isSearch(el)) return kind === 'password' || kind === 'one-time code';
    const words = ['name', 'id', 'placeholder', 'aria-label'].map((name) => el.getAttribute(name) ?? '');
    const plain = [...words, labelText(el)].join(' ').replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2');
    return SIGN_IN_WORDS.test(plain.replace(/[^\p{L}\p{N}]+/gu, ' ').toLowerCase());
  };
  const isDrawn = (el: El) => [...el.getClientRects()].length > 0 && styleOf(el).visibility === 'visible';
  const signsIn = (): boolean => {
    for (const el of everyElement(document))
      if (el.localName === 'input' && isDrawn(el) && isSignInField(el)) return true;
    return false;
  };
  /** Whether a field is one to look something up with, as far as the page says so itself: nobody signs in with it. */
  const isSearch = (el: El): boolean =>
    typeOf(el) === 'search' ||
    el.getAttribute('role') === 'searchbox' ||
    /^(q|query|search|search_?query)$/i.test(el.getAttribute('name') ?? '') ||
    !!el.closest('search,[role=search]');

  /** The words of a control that signs in by itself or leads to where one does, and of no banner about cookies. */
  const SIGN_IN_CONTROL = new RegExp(
    [
      'sign(ing)? ?in|log ?(in|on)|pass ?keys?|security key',
      '(continue|sign ?up|register) with(?!.*\\b(cookies?|ads|settings)\\b)',
      '(send|e ?mail|text) me (a|the) (link|code)|(magic|login) link',
      'anmelden|einloggen|se connecter|connexion|iniciar sesi[oó]n|accedi',
    ]
      .map((words) => `\\b(${words})\\b`)
      .join('|'),
  );
  /** Longer than a control's name that asks to sign in: a headline about signing in is a link, too. */
  const LONG_NAME = 60;
  /**
   * Whether an event is at a control to sign in with, which needs no field to do so: a passkey's button, or the one of
   * another site that signs in for this one.
   */
  const isAtSignIn = (e: PageEvent): boolean => {
    const path = e.composedPath().filter(isElement);
    const control = path.find((el) => el.matches(CONTROLS)) ?? path[0];
    const name = control ? nameOf(control) : '';
    return name.length <= LONG_NAME && SIGN_IN_CONTROL.test(name.replace(/[^\p{L}\p{N}]+/gu, ' ').toLowerCase());
  };

  /** What an event of the owner's says of a sign-in. */
  const handUse = (e: PageEvent): HandUse | undefined => {
    const at = e.composedPath()[0];
    const el = at && isElement(at) ? at : undefined;
    const isKey = e.type === 'keydown';
    // Looking through the whole page is for what may send a form, and for no key of a text.
    const sends = e.type === 'pointerdown' || e.type === 'click' || (isKey && (e.key === 'Enter' || e.key === ' '));
    if ((isKey && el && isSignInField(el)) || (sends && (signsIn() || isAtSignIn(e)))) return 'signIn';
    const types = e.type === 'beforeinput' || (e.type === 'keypress' && e.key?.length === 1 && e.key !== ' ');
    return types && !(el && isSearch(el) && !signsIn()) ? 'typed' : undefined;
  };

  /**
   * Which events get through; every document starts with none, before the page's own scripts run, and quail opens it to
   * the owner's hand (`unbrace`) when it isn't sending anything itself. So one that loads while quail acts is shut.
   */
  let braced: Brace | undefined = { let: 'none' };
  let landed = false;
  /** What was reported already: of what quail sent last, and of the owner's hand in this document. */
  const reported = new Set<string>();
  const report = (what: Told, kind = Object.keys(what)[0]) => {
    if (reported.has(kind) || !world.quailTold) return;
    reported.add(kind);
    world.quailTold(JSON.stringify(what));
  };
  /** Reports the owner's hand, unless as much or more was reported of it since quail opened the document to them. */
  const reportHand = (e: PageEvent) => {
    if (reported.has('signIn')) return;
    const as = handUse(e);
    if (!as && reported.has('typed')) return;
    report({ hand: window.origin === 'null' ? window.location.href : window.origin, as }, as ?? 'hand');
  };

  const judge = (e: PageEvent, brace: Brace): Stopped | undefined => {
    if (brace.let === 'none') return 'site';
    if (brace.let === 'keys') {
      const active = deepActive();
      if (active && secret(active)) return 'secret';
      // Once the key has gone down, the page may move the focus (a box for each digit does).
      if (landed || brace.id === undefined) return;
      const el = elementOf(brace.id);
      return el && inside(active, el) ? undefined : 'moved';
    }
    // Once the press has landed, the page may put another element under the pointer for the release.
    if (landed) return;
    const el = elementOf(brace.id);
    return el && countsAs(e.composedPath()[0], el) ? undefined : 'moved';
  };
  const guard = (e: PageEvent) => {
    if (!e.isTrusted || typing) return;
    // Before the page's own scripts hear it: the click may be the one that shows a password.
    for (const at of e.composedPath()) if (at.host && !isElement(at)) watchPart(at);
    if (!braced) return reportHand(e);
    const why = judge(e, braced);
    if (!why) {
      landed = true;
      return report({ landed: true });
    }
    report({ stopped: why });
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const INPUT = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'auxclick', 'dblclick', 'contextmenu'];
  /** An event quail sends itself to find out whether its listeners are still there. No page can guess its name. */
  const PROBE = `quail-${Math.random()}`;
  let probed = false;
  const heard = () => {
    probed = true;
  };
  const listen = () => {
    for (const name of [...INPUT, 'keydown', 'keypress', 'keyup', 'beforeinput'])
      window.addEventListener(name, guard, { capture: true });
    window.addEventListener(PROBE, heard, { capture: true });
  };
  listen();
  let late = false;
  /** Listens again when a script has opened the document anew (`document.open`), which takes every listener away. */
  const keepListening = () => {
    probed = false;
    window.dispatchEvent(new Event(PROBE, {}));
    if (probed) return;
    late = true;
    listen();
  };
  // As soon as something is written there, or the owner's hand would go unheard until quail sends something itself.
  new MutationObserver(keepListening).observe(document, { childList: true });

  const brace = (to: Brace): Braced => {
    keepListening();
    braced = to;
    landed = false;
    reported.clear();
    return { late };
  };

  const calls: Record<string, (arg: never) => unknown> = {
    see,
    aim,
    type,
    focused,
    scroll,
    bring,
    frameBox,
    over,
    element: (id: number) => elementOf(id),
    facts: (id: number) => {
      const el = elementOf(id);
      return el && factsOf(el);
    },
    brace,
    unbrace: () => {
      braced = undefined;
      for (const kind of ['hand', 'typed', 'signIn']) reported.delete(kind);
    },
    hide,
    unhide,
  };
  world.quail = (name, arg) => calls[name](arg as never);
}

/**
 * The script as Chrome gets it, for every document before the page's own scripts. A build that keeps function names
 * wraps functions in a helper of its own (`__name`), which a page doesn't have.
 */
export const inPageScript = (): string => `(() => { const __name = (f) => f; (${install})(${secretKind}); })()`;
