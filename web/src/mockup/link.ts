import type { MethodResult } from '../../../src/engine/protocol/results';
import type { Letter, MockupSummary, WidthName } from '../../../src/mockup/limits';
import { type Connection, saysLost, untilAnswered } from '../connection';
import { sendPicture } from '../pictureanswer';

/**
 * The narrow interface the Mockups pane depends on: the summary and the pages in, the owner's buttons and picture
 * answers out. The app gives it sessionMockupSource; the terminal's loopback page (a later item) gives it its own.
 * Nothing here takes a message from a mockup's frame: open, pick, point and keep are called from the pane's own
 * controls, and a point's words are what the frame reported, which the engine quotes as the mockup page's.
 */
export interface MockupSource {
  /** Calls `fn` with the current summary now (if known) and on every change. */
  onMockups(fn: (m: MockupSummary | undefined) => void): () => void;
  /** Cached per set, letter and changedAt; a failed fetch is not kept. */
  fetchHtml(set: string, letter: Letter, changedAt: number): Promise<{ html: string; width: WidthName }>;
  /** Calls `fn` once per picture request for this session. */
  onPictureRequest(fn: (r: { pictureId: string; set: string; letter: Letter }) => void): () => void;
  /** Sends a picture answer, with the page's measured height when there is a picture; once per pictureId. */
  answerPicture(a: { pictureId: string; png?: string; contentHeight?: number; outline: string; error?: string }): void;
  open(set: string, letter: Letter): void;
  pick(set: string, letter: Letter): void;
  point(set: string, letter: Letter, el: { tag: string; text: string; path: string }): void;
  keep(set: string, letter: Letter, path: string, overwrite?: boolean): Promise<MethodResult<'mockup.keep'>>;
}

/** What sessionMockupSource needs of a Connection. */
export type MockupConnection = Pick<Connection, 'request' | 'onEvent'>;

/** What it needs of the page's Conversations: the summary the store holds per session, and word when it changes. */
export interface MockupSummaries {
  get(sessionId: string): { mockups?: MockupSummary } | undefined;
  subscribe(fn: () => void): () => void;
}

/** Picture ids remembered per source, so a request seen twice is passed on once and answered once. */
const REMEMBERED_PICTURES = 64;
/**
 * Pages kept per source: a set's three versions and a few more, so switching A, B and C back and forth fetches
 * nothing. A version that changed has a new changedAt, so its old page is never shown again and ages out.
 */
const REMEMBERED_PAGES = 12;

/** Adds `id` to a bounded list of ids; false when it was already there. */
function remember(ids: string[], id: string): boolean {
  if (ids.includes(id)) return false;
  ids.push(id);
  if (ids.length > REMEMBERED_PICTURES) ids.shift();
  return true;
}

/**
 * The mockup source for one conversation of the app's connection. The summary comes from `stores` (which also takes
 * it from the open and attach replies, since mockups.changed is never replayed); without it, from mockups.changed
 * events alone. The owner's buttons fail quietly: the engine refuses a version that has gone, and the next summary
 * shows what holds. A pick or a pointed element the engine never answered is `lost` out loud, as the pane looks the
 * same without it. Keep's answer is the pane's to show.
 */
export function sessionMockupSource(
  connection: MockupConnection,
  sessionId: string,
  stores?: MockupSummaries,
  lost: (message: string) => void = () => {},
): MockupSource & { close(): void } {
  let current: MockupSummary | undefined = stores?.get(sessionId)?.mockups;
  const listeners = new Set<(m: MockupSummary | undefined) => void>();
  const pictureListeners = new Set<(r: { pictureId: string; set: string; letter: Letter }) => void>();
  const pages = new Map<string, Promise<{ html: string; width: WidthName }>>();
  const asked: string[] = [];
  const answered: string[] = [];

  const changed = (next: MockupSummary | undefined) => {
    if (next === current) return;
    current = next;
    for (const fn of listeners) fn(current);
  };

  const takeStored = () => {
    if (stores) changed(stores.get(sessionId)?.mockups);
  };
  const stopStore = stores?.subscribe(takeStored);
  const stopEvents = connection.onEvent((frame) => {
    if (frame.sessionId !== sessionId) return;
    const c = frame.controller;
    if (c?.kind === 'mockups.changed' && !stores) changed(c.mockups);
    if (c?.kind !== 'mockup.picture.requested' || !remember(asked, c.pictureId)) return;
    // While it catches up after a reconnect the store holds a new summary but tells nobody: without this, a version
    // just replaced would be drawn from the page kept for it before.
    takeStored();
    for (const fn of pictureListeners) fn({ pictureId: c.pictureId, set: c.set, letter: c.letter });
  });

  const fetchHtml = (set: string, letter: Letter, changedAt: number) => {
    const key = JSON.stringify([set, letter, changedAt]);
    const kept = pages.get(key);
    if (kept) return kept;
    const promise = untilAnswered(() => connection.request('mockup.html', { sessionId, set, letter }));
    pages.set(key, promise);
    if (pages.size > REMEMBERED_PAGES) pages.delete(pages.keys().next().value as string);
    // A failed fetch is not kept: the next call asks again.
    promise.catch(() => {
      if (pages.get(key) === promise) pages.delete(key);
    });
    return promise;
  };

  const quietly = (p: Promise<unknown>) => void p.catch(() => {});
  const orLost = (p: Promise<unknown>) => void p.catch(saysLost(lost));

  return {
    onMockups: (fn) => {
      listeners.add(fn);
      if (current) fn(current);
      return () => listeners.delete(fn);
    },
    fetchHtml,
    onPictureRequest: (fn) => {
      pictureListeners.add(fn);
      return () => pictureListeners.delete(fn);
    },
    answerPicture: (a) => {
      if (!remember(answered, a.pictureId)) return;
      const answer = a.error
        ? { sessionId, pictureId: a.pictureId, outline: a.outline, error: a.error }
        : {
            sessionId,
            pictureId: a.pictureId,
            outline: a.outline,
            ...(a.png ? { png: a.png } : {}),
            ...(a.png && a.contentHeight !== undefined ? { contentHeight: a.contentHeight } : {}),
          };
      sendPicture(() => connection.request('mockup.picture', answer));
    },
    open: (set, letter) => quietly(connection.request('mockup.open', { sessionId, set, letter })),
    pick: (set, letter) => orLost(connection.request('mockup.pick', { sessionId, set, letter })),
    point: (set, letter, el) =>
      orLost(connection.request('mockup.point', { sessionId, set, letter, tag: el.tag, text: el.text, path: el.path })),
    keep: (set, letter, path, overwrite) =>
      connection.request('mockup.keep', { sessionId, set, letter, path, ...(overwrite ? { overwrite: true } : {}) }),
    /** Stops listening to the connection and the store: the pane that used it has gone. */
    close: () => {
      stopStore?.();
      stopEvents();
      listeners.clear();
      pictureListeners.clear();
    },
  };
}
