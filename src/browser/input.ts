import { setTimeout as wait } from 'node:timers/promises';
import { BrowserError } from './errors';
import type { Aim, Brace, Braced, Cover, ElementFacts } from './inpage';
import type { PageKey } from './keys';
import type { CdpPipe } from './pipe';
import { type Frame, pageWords, type Tab } from './tab';

/** How long a frame may take to answer that it is braced. A page that is busy for longer gets nothing. */
const BRACE_MS = 2000;
/** How often a page that changes just as it is braced is braced again: nothing was sent to it by then. */
const BRACE_TRIES = 4;
/** How long the word of an event that arrived may take to come through, after the event itself is done with. */
const TOLD_MS = 500;

/** An element as an answer or a question names it: `button "Save"`. */
export const brief = (e: Pick<ElementFacts, 'role' | 'name'>): string =>
  e.name ? `${e.role} ${pageWords(e.name, 40)}` : e.role;

/** The number of a frame's element in the frame around it, looked up when no look has met it. */
async function elementOf(tab: Tab, frame: Frame, parent: Frame): Promise<number> {
  if (frame.element === undefined) throw new BrowserError('That frame has moved. Look again.', 'gone');
  await tab.frameIn(parent, frame.element);
  return frame.element;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Where to click for element `id` of a frame, in the page's own coordinates, with everything around it scrolled so
 * that it shows. Refuses when something else lies over it, in its own frame or in one around it.
 */
export async function placeOf(
  tab: Tab,
  { frame, document, id }: Omit<Target, 'brace'> & { id: number },
): Promise<{ x: number; y: number }> {
  const chain = tab.chain(frame);
  for (let i = chain.length - 1; i > 0; i--)
    await tab.call(chain[i], 'frameBox', { id: await elementOf(tab, chain[i - 1], chain[i]), show: true });
  const aim = await tab.call<Aim>(frame, 'aim', id, { document });
  if ('gone' in aim) throw new BrowserError('That element is gone from the page. Look again.', 'gone');
  if (aim.covered) throw covered(aim, aim.covered);
  let { x, y } = aim;
  for (let i = 0; i + 1 < chain.length; i++) {
    const [parent, element] = [chain[i + 1], await elementOf(tab, chain[i], chain[i + 1])];
    const at = async () => tab.call<Box | null>(parent, 'frameBox', { id: element });
    let box = await at();
    // A frame taller than the window: its part with the element may still be outside.
    if (box && (box.y + y < 0 || box.y + y > box.height)) {
      await tab.call(parent, 'bring', Math.round(box.y + y - box.height / 2));
      box = await at();
    }
    if (!box) throw new BrowserError('That frame is gone from the page. Look again.', 'gone');
    x += box.x;
    y += box.y;
    if (!(await tab.call<boolean>(parent, 'over', { id: element, x, y }))) throw covered(aim, {});
  }
  return { x, y };
}

function covered(e: ElementFacts, { role = 'another part of the page', name = '' }: Cover): BrowserError {
  const over = brief({ role, name });
  return new BrowserError(`${brief(e)} is covered by ${over}. Close or move that first, or scroll.`, 'gone');
}

/** What an input event is for: a document as it was judged, and what it lets through there. */
export interface Target {
  frame: Frame;
  /** The document that was in the frame then, by its world (Frame.world). */
  document: string;
  brace: Brace;
}

/**
 * Sends input that only the target may get. The page can move another frame under the pointer, the focus into one, or
 * go to another site altogether, in the moment between quail's last look and the event. So every document of the page
 * is shut first, and one that loads from then on starts shut (inpage.ts); only the target's lets its own event through.
 *
 * Throws, with nothing sent, when a frame doesn't answer, when the target's document has made way for another, or when
 * a site without a yes could hear the event first. Throws as well when the event was stopped, or never heard of: what
 * may not have arrived is no click.
 *
 * What stays open: a frame that opens its own document anew (`document.open`) in the one or two milliseconds between
 * its answer and the event gets an event that lands on it. The call then fails, as nobody told of it.
 */
async function braced(
  tab: Tab,
  target: Target,
  allowed: (frame: Frame) => boolean,
  send: () => Promise<void>,
): Promise<void> {
  tab.shut = true;
  try {
    await holdAll(tab, target, allowed);
    tab.met = {};
    await send();
    for (const end = Date.now() + TOLD_MS; !tab.met.landed && !tab.met.stopped && Date.now() < end; ) await wait(10);
  } finally {
    tab.shut = false;
    tab.openAll();
  }
}

/** The document a frame shows now, by its world. */
const documentOf = (frame: Frame) => frame.world?.context;

/** Shuts every document of the page but for the target's own event, and answers once all of them are, at one moment. */
async function holdAll(tab: Tab, target: Target, allowed: (frame: Frame) => boolean): Promise<void> {
  for (let i = 0; i < BRACE_TRIES; i++) {
    const held = [...tab.frames.values()].flatMap((frame) => (frame.world ? [{ frame, was: documentOf(frame) }] : []));
    if (tab.frames.get(target.frame.id) !== target.frame || documentOf(target.frame) !== target.document) throw moved();
    const answers = await Promise.all(held.map(({ frame }) => hold(tab, frame, target)));
    const same = held.every(({ frame, was }) => tab.frames.get(frame.id) === frame && documentOf(frame) === was);
    if (!same || answers.includes(undefined)) continue;
    for (const [n, { frame }] of held.entries())
      if (answers[n]?.late && !allowed(frame) && (await tab.hearsFirst(frame))) throw overhears(tab, frame);
    return;
  }
  throw moved();
}

/** Braces one frame. Undefined for one whose document is gone; throws for one that doesn't answer. */
async function hold(tab: Tab, frame: Frame, target: Target): Promise<Braced | undefined> {
  const brace: Brace = frame === target.frame ? target.brace : { let: 'none' };
  try {
    return await tab.call<Braced>(frame, 'brace', brace, { ms: BRACE_MS });
  } catch (e) {
    if (!(e instanceof BrowserError) || e.code !== 'timeout') return;
    const part =
      frame === tab.top ? 'The page' : `The part of the page from ${tab.siteOf(frame)?.key ?? 'an unknown site'}`;
    throw new BrowserError(`${part} is busy and didn't answer, so nothing was sent. Try again in a moment.`, 'timeout');
  }
}

const moved = () => new BrowserError('The page changed just then, so nothing was sent. Look again.', 'gone');

const overhears = (tab: Tab, frame: Frame) =>
  new BrowserError(
    `Nothing was sent: quail can't keep it from the part of the page from ${tab.siteOf(frame)?.key ?? 'an unknown site'}, which has no yes from the user. Ask them to do this in the browser window.`,
    'refused',
  );

/** Clicks at a place, which must be the target's element as the press gets there. */
export async function clickAt(
  pipe: CdpPipe,
  tab: Tab,
  target: Omit<Target, 'brace'> & { id: number },
  { x, y }: { x: number; y: number },
  allowed: (frame: Frame) => boolean,
): Promise<void> {
  const mouse = (type: string, button: string, clickCount: number) =>
    pipe.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount }, { session: tab.session });
  // The page may show or move something once the pointer is there; the press then has to find the element still.
  await mouse('mouseMoved', 'none', 0);
  await wait(30);
  await braced(tab, { ...target, brace: { let: 'click', id: target.id } }, allowed, async () => {
    await mouse('mousePressed', 'left', 1);
    await mouse('mouseReleased', 'left', 1);
  });
  if (tab.met.landed) return;
  if (tab.met.stopped)
    throw new BrowserError(
      'Something else moved under the pointer just before the click, so nothing was clicked. Look again.',
      'gone',
    );
  throw unheard('click');
}

/** Presses a key, which only the target's document may get, and there no secret field and no other than `id`. */
export async function pressKey(
  pipe: CdpPipe,
  tab: Tab,
  target: Omit<Target, 'brace'> & { id?: number },
  key: PageKey,
  allowed: (frame: Frame) => boolean,
): Promise<void> {
  const { text, commands, ...place } = key;
  const send = (type: string, more: object = {}) =>
    pipe.send('Input.dispatchKeyEvent', { type, ...place, ...more }, { session: tab.session });
  await braced(tab, { ...target, brace: { let: 'keys', id: target.id } }, allowed, async () => {
    await send(text === undefined ? 'rawKeyDown' : 'keyDown', { text, commands });
    await send('keyUp');
  });
  if (tab.met.landed) return;
  if (tab.met.stopped === 'secret') throw secretRefusal('password or code');
  if (tab.met.stopped)
    throw new BrowserError('The focus moved just before the key, so nothing was sent. Look again.', 'gone');
  throw unheard('key');
}

const unheard = (what: string) =>
  new BrowserError(
    `quail can't tell whether the ${what} arrived: nothing on the page took it. Look at the page before you try again.`,
    'gone',
  );

/** What the model is told when it would fill in a secret: whose job that is. */
export const secretRefusal = (kind: string) =>
  new BrowserError(
    `quail doesn't type into a ${kind} field or press keys in it. Ask the user to fill it in themselves in the browser window, then go on.`,
    'refused',
  );
