/**
 * How the frame shell puts a mockup's HTML into its own document, and how it names an element the owner points at.
 * Pure DOM work on documents passed in, so a test can run it on a fake document.
 */

/** Link relations that would make the browser reach out before anything runs; the frame's policy refuses them anyway. */
const RESOURCE_HINTS = new Set(['preconnect', 'dns-prefetch', 'prefetch', 'preload', 'modulepreload', 'prerender']);

/**
 * Elements that would load another document. The frame's policy keeps them off the network, but a nested frame has a
 * window of its own, with the WebRTC constructors the shell took away from this one (shell.ts, RTC_NAMES).
 */
const EMBEDS = 'iframe, frame, frameset, object, embed';

/**
 * Sent by a module script queued after a mockup's own module scripts, which run after adoptHtml returns: their code
 * waiting for DOMContentLoaded or load would otherwise wait for events already sent. It removes itself.
 */
export const LOADED_EVENTS_SCRIPT = [
  "document.querySelector('script[data-quail-loaded]')?.remove();",
  "document.dispatchEvent(new Event('DOMContentLoaded', { bubbles: true }));",
  "dispatchEvent(new Event('load'));",
].join('\n');

/** The most ancestors describeElement names above the element. */
const PATH_ANCESTORS = 4;

/** The caps on what describeElement returns, the same as the pane's (SHELL_CAPS in messages.ts). */
const TAG_CAP = 16;
const TEXT_CAP = 60;
const PATH_CAP = 120;

/**
 * Replaces `target`'s head and body with `parsed`'s, so inline scripts run and the shell's listeners survive. Never
 * document.open() or document.write(): they would replace the document and the listeners with it. A script parsed by
 * DOMParser never runs, and neither does a copy of one, so each is replaced by a fresh script with the same attributes
 * and text, in document order; a fresh inline script runs as it is inserted. Elements that would refresh, rebase,
 * reach out or load another document (meta http-equiv, base, resource-hint links, frames, objects, embeds) are dropped
 * first. Last, DOMContentLoaded and load are sent again, so mockup code waiting for them runs: at once, or, when the
 * mockup has module scripts (which run later, in order), from a module script queued after them.
 */
export function adoptHtml(target: Document, parsed: Document): void {
  clean(parsed);
  copyAttributes(parsed.documentElement, target.documentElement);
  copyAttributes(parsed.body, target.body);
  target.head.replaceChildren(...[...parsed.head.childNodes].map((n) => target.importNode(n, true)));
  target.body.replaceChildren(...[...parsed.body.childNodes].map((n) => target.importNode(n, true)));
  const scripts = [...target.head.querySelectorAll('script'), ...target.body.querySelectorAll('script')];
  if (runScripts(target, scripts)) {
    queueLoadedEvents(target);
    return;
  }
  const view = target.defaultView as (Window & typeof globalThis) | null;
  if (!view) return;
  target.dispatchEvent(new view.Event('DOMContentLoaded', { bubbles: true }));
  view.dispatchEvent(new view.Event('load'));
}

/**
 * Adds `parsed`'s head and body content to the end of `target`'s body, cleaned as adoptHtml cleans, with its scripts
 * run: what the shell's document.write does, since the real one would replace the document and the shell with it.
 */
export function appendHtml(target: Document, parsed: Document): void {
  clean(parsed);
  const nodes = [...parsed.head.childNodes, ...parsed.body.childNodes].map((n) => target.importNode(n, true));
  for (const node of nodes) target.body.appendChild(node);
  const scripts = nodes.flatMap((n) =>
    n.nodeType === 1
      ? [...((n as Element).localName === 'script' ? [n as Element] : []), ...(n as Element).querySelectorAll('script')]
      : [],
  );
  runScripts(target, scripts);
}

/**
 * Removes `root` if adoptHtml would have left it out (a frame, object, embed, refresh meta, base or resource hint), and
 * every such element under it: the shell's watch on the document calls this for each node a mockup's script adds.
 */
export function removeUnwanted(root: Node): void {
  if (root.nodeType !== 1) return;
  const el = root as Element;
  const found = isUnwanted(el) ? [el] : [...el.querySelectorAll('*')].filter(isUnwanted);
  for (const node of found) node.parentNode?.removeChild(node);
}

/** Drops from `doc` everything adoptHtml leaves out. */
function clean(doc: Document): void {
  for (const el of unwanted(doc)) el.parentNode?.removeChild(el);
}

/**
 * Replaces each of `scripts` (already in `target`) with a fresh one with the same attributes and text, so it runs;
 * whether any was a module. A fresh module script is made in-order (async false), as a parsed page runs its modules.
 */
function runScripts(target: Document, scripts: Element[]): boolean {
  let modules = false;
  for (const old of scripts) {
    // An earlier script may have removed this one; it would not have run in a browser either.
    if (!old.parentNode) continue;
    const fresh = target.createElement('script');
    copyAttributes(old, fresh);
    fresh.textContent = old.textContent;
    if (isModule(fresh)) {
      modules = true;
      if (!fresh.hasAttribute('async')) fresh.async = false;
    }
    old.replaceWith(fresh);
  }
  return modules;
}

function isModule(script: Element): boolean {
  return (script.getAttribute('type') ?? '').trim().toLowerCase() === 'module';
}

/** Appends the module script that sends DOMContentLoaded and load after the mockup's own modules have run. */
function queueLoadedEvents(target: Document): void {
  const script = target.createElement('script');
  script.setAttribute('type', 'module');
  script.setAttribute('data-quail-loaded', '');
  script.async = false;
  script.textContent = LOADED_EVENTS_SCRIPT;
  target.body.appendChild(script);
}

/** The elements of `doc` that adoptHtml leaves out. */
function unwanted(doc: Document): Element[] {
  return [...doc.querySelectorAll('*')].filter(isUnwanted);
}

/** Whether adoptHtml leaves `el` out: it would refresh, rebase, reach out or load another document. */
function isUnwanted(el: Element): boolean {
  if (el.matches(EMBEDS) || el.localName === 'base') return true;
  if (el.localName === 'meta') return el.hasAttribute('http-equiv');
  if (el.localName !== 'link') return false;
  const rels = (el.getAttribute('rel') ?? '').toLowerCase().split(/\s+/);
  return rels.some((rel) => RESOURCE_HINTS.has(rel));
}

function copyAttributes(from: Element, to: Element): void {
  for (const name of from.getAttributeNames()) to.setAttribute(name, from.getAttribute(name) ?? '');
}

/**
 * The element the owner pointed at, in words the model can find in its own HTML: the tag in lower case; its text
 * (aria-label, alt, placeholder, value, or its text with spaces collapsed), first 60 characters; and a path of up to
 * four ancestors below body, each its tag and first class (`form > div.row > button`), at most 120 characters.
 */
export function describeElement(el: Element): { tag: string; text: string; path: string } {
  return { tag: el.localName.slice(0, TAG_CAP), text: textOf(el).slice(0, TEXT_CAP).trim(), path: pathOf(el) };
}

/** Elements whose text is not words on the page: code, styles, fallbacks and the head. */
const UNSEEN_TEXT = new Set(['script', 'style', 'noscript', 'template', 'head']);

function textOf(el: Element): string {
  for (const name of ['aria-label', 'alt', 'placeholder']) {
    const value = el.getAttribute(name)?.trim();
    if (value) return value;
  }
  const value = (el as Partial<HTMLInputElement>).value;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  // A click on the page's edges lands on html (or head): what the owner saw there is the body's words.
  const from = el.localName === 'html' || el.localName === 'head' ? (el.ownerDocument?.body ?? el) : el;
  return visibleText(from);
}

/**
 * The words under `root`, spaces collapsed, leaving out UNSEEN_TEXT; it stops once it has TEXT_CAP characters, so a
 * click on a huge page reads no more than it reports. A walk of its own rather than a TreeWalker, so it can skip a
 * whole subtree and the tests' DOM can run it.
 */
function visibleText(root: Node): string {
  let text = '';
  const walk = (node: Node): boolean => {
    if (node.nodeType === 3) {
      text = `${text}${node.nodeValue ?? ''}`.replace(/\s+/g, ' ');
      return text.trim().length >= TEXT_CAP;
    }
    if (node.nodeType !== 1 || UNSEEN_TEXT.has((node as Element).localName)) return false;
    for (const child of Array.from(node.childNodes)) if (walk(child)) return true;
    return false;
  };
  walk(root);
  return text.trim();
}

function pathOf(el: Element): string {
  const steps: string[] = [];
  for (let n: Element | null = el; n && steps.length <= PATH_ANCESTORS; n = n.parentNode as Element | null) {
    if (n.nodeType !== 1 || n.localName === 'body' || n.localName === 'html') break;
    steps.unshift(stepOf(n));
  }
  // The steps nearest the element say the most, so those far from it go first.
  while (steps.length > 1 && steps.join(' > ').length > PATH_CAP) steps.shift();
  return steps.join(' > ').slice(-PATH_CAP);
}

function stepOf(el: Element): string {
  const first = (el.getAttribute('class') ?? '').trim().split(/\s+/)[0];
  return first ? `${el.localName}.${first}` : el.localName;
}
