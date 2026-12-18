import { MAX_OUTLINE_CHARS } from '../../../src/mockup/limits';

/**
 * The outline of a mockup the model gets with every show and look, as text: what a reader of the page would find on
 * it (headings, buttons, links, form fields with their labels, images with their alt text), nested under the page's
 * landmarks, and which elements are wider than the page. It needs layout, so the frame shell walks its own document;
 * a model without vision still learns what it drew. Everything in it is the page's own words, which the model wrote,
 * so labels are quoted as JSON and cut short: a label can't pass for a line of the outline.
 */

/** The part of an Element the walk reads, so a test can build a tree by hand. */
export interface OutlineSource {
  tagName: string;
  getAttribute(name: string): string | null;
  textContent: string | null;
  children: ArrayLike<OutlineSource>;
  getBoundingClientRect(): { width: number; right: number };
}

/** The most elements listed; the rest are counted. Enough for a screen, few enough to read in one look. */
export const MAX_OUTLINE_LINES = 80;

/** The longest label quoted, in characters. */
const MAX_LABEL = 60;

/** Room kept for the closing "… and N more" line under MAX_OUTLINE_CHARS. */
const MORE_ROOM = 24;

/** Elements whose content is never part of the page as a reader sees it. */
const SKIPPED = new Set(['script', 'style', 'template', 'noscript', 'head', 'meta', 'link', 'title', 'option']);

/** Landmarks and groups: listed by name (and aria-label), with what is inside them indented under them. */
const CONTAINERS = new Set(['header', 'nav', 'main', 'footer', 'aside', 'section', 'form', 'dialog', 'fieldset']);

/** Input types that are buttons. */
const BUTTON_INPUTS = new Set(['submit', 'button', 'reset', 'image']);

/** The input types HTML has; any other type attribute is read as text, as a browser reads it. */
const INPUT_TYPES = new Set([
  'text',
  'email',
  'password',
  'search',
  'tel',
  'url',
  'number',
  'range',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
  'color',
  'checkbox',
  'radio',
  'file',
]);

/** A tag name as the outline writes it: a plain lowercase name, or `element` (the engine reads no other). */
const PLAIN_TAG = /^[a-z][a-z0-9-]{0,40}$/;
const plainTag = (tag: string) => (PLAIN_TAG.test(tag) ? tag : 'element');

/** Text as one line: spaces collapsed, cut to MAX_LABEL with an ellipsis. */
function oneLine(text: string | null | undefined): string {
  const flat = (text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_LABEL ? `${flat.slice(0, MAX_LABEL - 1)}…` : flat;
}

const quoted = (text: string) => JSON.stringify(text);

const tagOf = (el: OutlineSource) => el.tagName.toLowerCase();

/** An attribute as one line, or '' when it is missing or blank. */
const attr = (el: OutlineSource, name: string) => oneLine(el.getAttribute(name));

/** The labels `label[for]` gives, by the id they name. */
function labelsFor(body: OutlineSource): Map<string, string> {
  const labels = new Map<string, string>();
  const visit = (el: OutlineSource) => {
    if (tagOf(el) === 'label') {
      const id = el.getAttribute('for');
      if (id && !labels.has(id)) labels.set(id, oneLine(el.textContent));
    }
    for (const child of Array.from(el.children)) visit(child);
  };
  visit(body);
  return labels;
}

/** Whether a reader never sees the element: hidden, aria-hidden, or a hidden input. */
function isHidden(el: OutlineSource): boolean {
  if (el.getAttribute('hidden') !== null || el.getAttribute('aria-hidden') === 'true') return true;
  return tagOf(el) === 'input' && (el.getAttribute('type') ?? '').toLowerCase() === 'hidden';
}

/** What the walk is in: the labels by id, and the text of the label an element sits in. */
interface Scope {
  labels: Map<string, string>;
  wrappingLabel?: string;
}

/** A form field's label: aria-label, a label[for] its id, the label around it, then its placeholder. */
function fieldLabel(el: OutlineSource, scope: Scope): string {
  const id = el.getAttribute('id');
  return (
    attr(el, 'aria-label') ||
    (id ? (scope.labels.get(id) ?? '') : '') ||
    scope.wrappingLabel ||
    attr(el, 'placeholder') ||
    attr(el, 'title')
  );
}

const labelled = (kind: string, label: string, missing: string) =>
  label ? `${kind} ${quoted(label)}` : `${kind} ${missing}`;

/**
 * The element's line when the outline lists it, and whether its content is listed under it: a container's is, a
 * control's isn't (its text is its label). Undefined for an element that isn't listed itself.
 */
function describe(el: OutlineSource, scope: Scope): { line: string; inside: boolean } | undefined {
  const tag = tagOf(el);
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  const name = () => attr(el, 'aria-label') || oneLine(el.textContent) || attr(el, 'title');
  const heading = /^h([1-6])$/.exec(tag);
  if (heading) return { line: labelled(`heading ${heading[1]}`, name(), '(empty)'), inside: false };
  if (role === 'heading') {
    const given = (el.getAttribute('aria-level') ?? '').trim();
    const level = /^[1-6]$/.test(given) ? given : '2';
    return { line: labelled(`heading ${level}`, name(), '(empty)'), inside: false };
  }
  if (tag === 'button' || role === 'button') return { line: labelled('button', name(), '(no label)'), inside: false };
  if (tag === 'a' || role === 'link') return { line: labelled('link', name(), '(no label)'), inside: false };
  if (tag === 'input') {
    const given = (el.getAttribute('type') ?? '').trim().toLowerCase();
    const type = BUTTON_INPUTS.has(given) || INPUT_TYPES.has(given) ? given : 'text';
    if (BUTTON_INPUTS.has(type)) {
      const label = attr(el, 'aria-label') || attr(el, 'value') || attr(el, 'alt');
      return { line: labelled('button', label, '(no label)'), inside: false };
    }
    return { line: labelled(`input ${type}`, fieldLabel(el, scope), '(no label)'), inside: false };
  }
  if (tag === 'select' || tag === 'textarea')
    return { line: labelled(tag, fieldLabel(el, scope), '(no label)'), inside: false };
  if (tag === 'img' || role === 'img') {
    const alt = el.getAttribute('alt') ?? el.getAttribute('aria-label');
    return { line: alt === null ? 'image (no alt)' : `image ${quoted(oneLine(alt))}`, inside: false };
  }
  if (CONTAINERS.has(tag)) {
    const label = attr(el, 'aria-label');
    return { line: label ? `${tag} ${quoted(label)}` : tag, inside: true };
  }
  return undefined;
}

/** How far the element reaches past the page's right edge, in whole px; 0 when it doesn't. */
function overflow(el: OutlineSource, pageWidth: number): number {
  const right = el.getBoundingClientRect().right;
  return Number.isFinite(right) && right > pageWidth + 0.5 ? Math.ceil(right - pageWidth) : 0;
}

const overflowWords = (by: number) => (by > 0 ? ` (overflows the width by ${by} px)` : '');

/**
 * The outline of a page: first `Page 1280 × 975 px`, then one line per element listed, indented two spaces per
 * enclosing listed element. An element whose right edge is past the page's width is flagged with by how much; so is
 * the outermost unlisted element that is, so a wide table or row is named even when nothing in it is listed. After
 * MAX_OUTLINE_LINES elements, or near MAX_OUTLINE_CHARS, the rest are counted: `… and 12 more`.
 */
export function outlineOf(body: OutlineSource, page: { width: number; height: number }): string {
  const lines: string[] = [];
  const scope: Scope = { labels: labelsFor(body) };

  const walk = (el: OutlineSource, depth: number, inOverflow: boolean, wrappingLabel: string | undefined) => {
    const tag = tagOf(el);
    if (SKIPPED.has(tag) || isHidden(el)) return;
    const here: Scope = { ...scope, wrappingLabel };
    const found = describe(el, here);
    const by = overflow(el, page.width);
    let childDepth = depth;
    let childOverflow = inOverflow;
    if (found) {
      lines.push(`${'  '.repeat(depth)}${found.line}${overflowWords(by)}`);
      if (!found.inside) return;
      childDepth = depth + 1;
    } else if (by > 0 && !inOverflow) {
      lines.push(`${'  '.repeat(depth)}${plainTag(tag)}${overflowWords(by)}`);
      childDepth = depth + 1;
      childOverflow = true;
    }
    const label = tag === 'label' ? oneLine(el.textContent) : wrappingLabel;
    for (const child of Array.from(el.children)) walk(child, childDepth, childOverflow, label);
  };
  for (const child of Array.from(body.children)) walk(child, 0, false, undefined);

  const head = `Page ${Math.round(page.width)} × ${Math.round(page.height)} px`;
  const out = [head];
  let length = head.length;
  for (const [i, line] of lines.entries()) {
    const rest = lines.length - i;
    if (i >= MAX_OUTLINE_LINES || length + 1 + line.length > MAX_OUTLINE_CHARS - MORE_ROOM) {
      out.push(`… and ${rest} more`);
      break;
    }
    out.push(line);
    length += 1 + line.length;
  }
  return out.join('\n');
}
