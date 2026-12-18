import { pictureSize, SMALLER_PICTURE } from '../../../src/mockup/picture';

/**
 * The frame shell draws its own document into a PNG for the model: the document cloned with every element's computed
 * style written into it, put in an SVG foreignObject, loaded as an image and drawn into a canvas at the size
 * pictureSize gives. One renderer on every surface, and what it draws is the page as the owner's pane lays it out.
 * Its known gaps (pseudo-elements, scroll positions, hover states) matter little for a static mockup. Safari won't
 * let a page read a canvas it drew SVG into, so there the answer is an error and the model gets the outline alone.
 */

/** What drawPicture gives: the PNG in base64 with its size in pixels, or why there is none, in words. */
export type Drawn = { png: string; width: number; height: number } | { error: string };

/** What a browser that won't let the page read its own picture (Safari) is told. */
export const REFUSED = 'this browser does not let quail read the picture';

/** What a page whose PNG is over the cap even at SMALLER_PICTURE is told. */
export const TOO_LARGE = 'too large';

/** The longest error the shell may send (SHELL_CAPS.error is 300). */
const MAX_ERROR = 200;

/** Why a picture couldn't be drawn, in words that fit one line of the model's answer. */
export function pictureError(e: unknown): string {
  if ((e as { name?: unknown } | null)?.name === 'SecurityError') return REFUSED;
  const message = e instanceof Error ? e.message : String(e);
  const flat = message.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR);
  return flat ? `the picture could not be drawn (${flat})` : 'the picture could not be drawn';
}

/** The SVG document a picture is drawn from: the serialized page in a foreignObject the size of the drawn part. */
export function svgOf(markup: string, width: number, height: number): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">`,
    `<foreignObject width="100%" height="100%">${markup}</foreignObject>`,
    '</svg>',
  ].join('');
}

/**
 * Writes `source`'s computed style into `clone`'s style attribute, and what the markup doesn't hold into its
 * attributes (a field's current value, whether a box is checked, a readable canvas as an image), for the element and
 * everything in it. The two trees have the same shape: the clone is a deep copy not yet changed.
 */
function inlineState(source: Element, clone: Element, win: Window): void {
  const computed = win.getComputedStyle(source);
  const style = (clone as HTMLElement).style;
  if (style)
    for (let i = 0; i < computed.length; i++) {
      const name = computed[i];
      style.setProperty(name, computed.getPropertyValue(name), computed.getPropertyPriority(name));
    }
  const tag = source.tagName.toLowerCase();
  if (tag === 'input') {
    const input = source as HTMLInputElement;
    clone.setAttribute('value', input.value);
    if (input.checked) clone.setAttribute('checked', '');
    else clone.removeAttribute('checked');
  } else if (tag === 'textarea') {
    clone.textContent = (source as HTMLTextAreaElement).value;
  } else if (tag === 'option') {
    if ((source as HTMLOptionElement).selected) clone.setAttribute('selected', '');
    else clone.removeAttribute('selected');
  }
  for (let i = 0; i < source.children.length; i++) inlineState(source.children[i], clone.children[i], win);
  if (tag === 'canvas') canvasAsImage(source as HTMLCanvasElement, clone);
}

/**
 * Gives the clone's root the body's background when the page's own root has none, as a browser does: it paints the
 * body's background over the whole canvas, also above a heading whose top margin pushes the body down. In the
 * picture the root is just an element, so without this a strip of white shows there that the pane doesn't.
 */
function paintRootAsBody(doc: Document, clone: HTMLElement, win: Window): void {
  const root = win.getComputedStyle(doc.documentElement);
  const transparent =
    root.backgroundImage === 'none' && /^(transparent|rgba\(0, 0, 0, 0\))$/.test(root.backgroundColor);
  if (!transparent || !doc.body) return;
  const body = win.getComputedStyle(doc.body);
  for (const name of [
    'background-color',
    'background-image',
    'background-repeat',
    'background-position',
    'background-size',
  ])
    clone.style.setProperty(name, body.getPropertyValue(name));
}

/** Puts an image of a canvas in its clone's place; a canvas that can't be read is left blank. */
function canvasAsImage(source: HTMLCanvasElement, clone: Element): void {
  let url: string;
  try {
    url = source.toDataURL('image/png');
  } catch {
    return;
  }
  const img = clone.ownerDocument.createElement('img');
  img.setAttribute('src', url);
  img.setAttribute('style', clone.getAttribute('style') ?? '');
  clone.replaceWith(img);
}

/** The PNG in base64 of `img` drawn at `size`, on white, as a browser shows a page with no background. */
function pngOf(doc: Document, img: HTMLImageElement, width: number, height: number): string {
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2D canvas');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  context.drawImage(img, 0, 0, width, height);
  const url = canvas.toDataURL('image/png');
  return url.slice(url.indexOf(',') + 1);
}

/**
 * Draws `doc` (the shell's own document, laid out at `width` CSS px, its content `contentHeight` tall as the shell
 * measured it) into a PNG of at most `maxChars` base64 characters: at pictureSize(width, contentHeight), once more at SMALLER_PICTURE of it when that is over, then an
 * error. Scripts are left out of the picture's copy, so nothing in it runs again.
 */
export async function drawPicture(
  doc: Document,
  width: number,
  contentHeight: number,
  maxChars: number,
): Promise<Drawn> {
  const win = doc.defaultView;
  if (!win) return { error: 'the page has no window' };
  try {
    const first = pictureSize(width, contentHeight);
    const clone = doc.documentElement.cloneNode(true) as HTMLElement;
    inlineState(doc.documentElement, clone, win);
    for (const script of [...clone.querySelectorAll('script')]) script.remove();
    paintRootAsBody(doc, clone, win);
    clone.style.setProperty('width', `${first.drawnWidth}px`);
    clone.style.setProperty('height', `${first.drawnHeight}px`);
    clone.style.setProperty('overflow', 'hidden');
    const markup = new win.XMLSerializer().serializeToString(clone);
    const img = new win.Image();
    // Set as an attribute: the frame page names no file to load in its text (test/web-build.test.ts), and this is a
    // data: URL made here, which the frame's img-src allows.
    img.setAttribute(
      'src',
      `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgOf(markup, first.drawnWidth, first.drawnHeight))}`,
    );
    await img.decode();
    for (const shrink of [1, SMALLER_PICTURE]) {
      const size = pictureSize(width, contentHeight, shrink);
      const png = pngOf(doc, img, size.width, size.height);
      if (png.length <= maxChars) return { png, width: size.width, height: size.height };
    }
    return { error: TOO_LARGE };
  } catch (e) {
    return { error: pictureError(e) };
  }
}
