/**
 * How the frame shell puts a mockup's HTML into its own document, and how it names an element the owner points at.
 * Pure DOM work on documents passed in, so a test can run it on a fake document.
 */

/** Link relations that would make the browser reach out before anything runs; the frame's policy refuses them anyway. */
const RESOURCE_HINTS = new Set(['preconnect', 'dns-prefetch', 'prefetch', 'preload', 'modulepreload', 'prerender']);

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
 * and text, in document order; a fresh inline script runs as it is inserted. Elements that would refresh, rebase or
 * reach out (meta http-equiv, base, resource-hint links) are dropped first. Last, DOMContentLoaded and load are sent
 * again, so mockup code waiting for them runs.
 */
export function adoptHtml(target: Document, parsed: Document): void {
  for (const el of unwanted(parsed)) el.parentNode?.removeChild(el);
  copyAttributes(parsed.documentElement, target.documentElement);
  copyAttributes(parsed.body, target.body);
  target.head.replaceChildren(...[...parsed.head.childNodes].map((n) => target.importNode(n, true)));
  target.body.replaceChildren(...[...parsed.body.childNodes].map((n) => target.importNode(n, true)));
  const scripts = [...target.head.querySelectorAll('script'), ...target.body.querySelectorAll('script')];
  for (const old of scripts) {
    // An earlier script may have removed this one; it would not have run in a browser either.
    if (!old.parentNode) continue;
    const fresh = target.createElement('script');
    copyAttributes(old, fresh);
    fresh.textContent = old.textContent;
    old.replaceWith(fresh);
  }
  const view = target.defaultView as (Window & typeof globalThis) | null;
  if (!view) return;
  target.dispatchEvent(new view.Event('DOMContentLoaded', { bubbles: true }));
  view.dispatchEvent(new view.Event('load'));
}

/** The elements of `doc` that adoptHtml leaves out. */
function unwanted(doc: Document): Element[] {
  const metas = [...doc.querySelectorAll('meta')].filter((m) => m.hasAttribute('http-equiv'));
  const links = [...doc.querySelectorAll('link')].filter((l) =>
    (l.getAttribute('rel') ?? '')
      .toLowerCase()
      .split(/\s+/)
      .some((rel) => RESOURCE_HINTS.has(rel)),
  );
  return [...metas, ...doc.querySelectorAll('base'), ...links];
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
  return { tag: el.localName.slice(0, TAG_CAP), text: textOf(el).slice(0, TEXT_CAP), path: pathOf(el) };
}

function textOf(el: Element): string {
  for (const name of ['aria-label', 'alt', 'placeholder']) {
    const value = el.getAttribute(name)?.trim();
    if (value) return value;
  }
  const value = (el as Partial<HTMLInputElement>).value;
  if (typeof value === 'string' && value.trim() !== '') return value.trim();
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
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
