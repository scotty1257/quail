import { setTimeout as wait } from 'node:timers/promises';
import { plainLine } from '../util/text';
import { BrowserError } from './errors';
import type { Aim, Brace, ElementFacts, Landed } from './inpage';
import type { PageKey } from './keys';
import type { CdpPipe } from './pipe';
import { type Frame, pageWords, type Tab } from './tab';

/** A frame that doesn't answer this soon isn't waited for: a hung one can't take an input event either. */
const BRACE_MS = 1000;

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
export async function placeOf(tab: Tab, frame: Frame, id: number): Promise<{ x: number; y: number }> {
  const chain = tab.chain(frame);
  for (let i = chain.length - 1; i > 0; i--)
    await tab.call(chain[i], 'frameBox', { id: await elementOf(tab, chain[i - 1], chain[i]), show: true });
  const aim = await tab.call<Aim>(frame, 'aim', id);
  if ('gone' in aim) throw new BrowserError('That element is gone from the page. Look again.', 'gone');
  if (aim.covered) throw covered(aim, aim.covered);
  let { x, y } = aim;
  for (let i = 0; i + 1 < chain.length; i++) {
    const [parent, element] = [chain[i + 1], await elementOf(tab, chain[i], chain[i + 1])];
    const at = async () => tab.call<Box | null>(parent, 'frameBox', { id: element });
    let box = await at();
    // A frame taller than the window: its part with the element may still be outside.
    if (box && (box.y + y < 0 || box.y + y > box.height)) {
      await tab.call(parent, 'scroll', { dy: Math.round(box.y + y - box.height / 2) });
      box = await at();
    }
    if (!box) throw new BrowserError('That frame is gone from the page. Look again.', 'gone');
    x += box.x;
    y += box.y;
    if (!(await tab.call<boolean>(parent, 'over', { id: element, x, y })))
      throw covered(aim, 'another part of the page');
  }
  return { x, y };
}

const covered = (e: ElementFacts, by: string) =>
  new BrowserError(`${brief(e)} is covered by ${plainLine(by)}. Close or move that first, or scroll.`, 'gone');

/**
 * Sends input while every frame of the page lets through only what `braces` gives it; a frame it leaves out lets
 * nothing through. The page can move another frame under the pointer, or the focus into one, in the moment between
 * quail's last look and the event: this is what keeps a site without a yes from getting it even then.
 */
async function braced(tab: Tab, braces: Map<Frame, Brace>, send: () => Promise<void>): Promise<Landed> {
  const frames = [...tab.frames.values()].filter((f) => f.world);
  const hold = (f: Frame) => tab.call(f, 'brace', braces.get(f) ?? { let: 'none' }, BRACE_MS);
  const release = async (f: Frame) => tab.call<Landed>(f, 'unbrace', undefined, BRACE_MS).catch(() => undefined);
  let met: (Landed | undefined)[] = [];
  try {
    await Promise.all(frames.map((f) => (braces.has(f) ? hold(f) : hold(f).catch(() => {}))));
    await send();
  } finally {
    met = await Promise.all(frames.map(release));
  }
  // A frame that can't say any more has gone to another document, which the input itself has done.
  const landed = met.some((m, i) => (m ? m.landed : braces.has(frames[i])));
  return { landed, stopped: met.find((m) => m?.stopped)?.stopped };
}

/** Clicks at a place, which must be element `id` of `frame` as the press gets there. */
export async function clickAt(
  pipe: CdpPipe,
  tab: Tab,
  frame: Frame,
  id: number,
  { x, y }: { x: number; y: number },
): Promise<void> {
  const mouse = (type: string, button: string, clickCount: number) =>
    pipe.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount }, { session: tab.session });
  // The page may show or move something once the pointer is there; the press then has to find the element still.
  await mouse('mouseMoved', 'none', 0);
  await wait(30);
  const met = await braced(tab, new Map([[frame, { let: 'click', id }]]), async () => {
    await mouse('mousePressed', 'left', 1);
    await mouse('mouseReleased', 'left', 1);
  });
  if (!met.landed && met.stopped)
    throw new BrowserError(
      'Something else moved under the pointer just before the click, so nothing was clicked. Look again.',
      'gone',
    );
}

/** Presses a key, which only the frames in `allowed` may get, and no secret field. */
export async function pressKey(pipe: CdpPipe, tab: Tab, allowed: Frame[], key: PageKey): Promise<void> {
  const { text, commands, ...place } = key;
  const send = (type: string, more: object = {}) =>
    pipe.send('Input.dispatchKeyEvent', { type, ...place, ...more }, { session: tab.session });
  const met = await braced(tab, new Map(allowed.map((f) => [f, { let: 'keys' }])), async () => {
    await send(text === undefined ? 'rawKeyDown' : 'keyDown', { text, commands });
    await send('keyUp');
  });
  if (met.landed || !met.stopped) return;
  throw met.stopped === 'secret'
    ? secretRefusal('password or code')
    : new BrowserError('The focus moved to another site just before the key, so nothing was sent. Look again.', 'gone');
}

/** What the model is told when it would fill in a secret: whose job that is. */
export const secretRefusal = (kind: string) =>
  new BrowserError(
    `quail doesn't type into a ${kind} field or press keys in it. Ask the user to fill it in themselves in the browser window, then go on.`,
    'refused',
  );
