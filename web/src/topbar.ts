/**
 * What a conversation's top bar says at its left: which conversation this is. Pure, so a test can ask what each
 * conversation is called there without drawing the page.
 */
import { showsProject } from './pickers';
import type { StatusLine } from './store';

/** What the sidebar calls a conversation with no title yet (recent.ts), so the two always agree. */
const UNTITLED = 'Untitled conversation';

/** The top bar's heading: the conversation's title, then its mode and project in muted type. */
export interface ConversationHeading {
  title: string;
  /** "code, quail": the mode, then the project's folder by its last part where the mode works in a project. */
  facts: string;
}

/** The last part of a folder's path, which names it: `quail` for `/Users/me/source/quail/`. */
const folderOf = (path: string): string => path.split('/').filter(Boolean).at(-1) ?? path;

/**
 * The heading for a conversation's status line. An untitled conversation is called what the sidebar calls it. Only
 * Code and Work name their folder: a chat or a question runs in the server's own folder, which says nothing about it.
 */
export function conversationHeading(status: Pick<StatusLine, 'title' | 'mode' | 'cwd'>): ConversationHeading {
  const title = status.title?.trim() || UNTITLED;
  const folder = showsProject(status.mode) && status.cwd ? folderOf(status.cwd) : undefined;
  return { title, facts: folder ? `${status.mode}, ${folder}` : status.mode };
}

/** The element that scrolls the transcript, as much of it as watchScroll uses, so a test can hand it a stub. */
interface Scroller {
  scrollTop: number;
  addEventListener(type: 'scroll', listener: () => void, options: AddEventListenerOptions): void;
  removeEventListener(type: 'scroll', listener: () => void): void;
}

/**
 * Marks `host` (the conversation) with `data-scrolled` while its transcript is scrolled down from the top, and clears
 * the mark at the top. The stylesheet fades the transcript out under the top bar only while the mark is there: at
 * rest the first message sits 16px under the bar, and a fade there would dim it. Returns the way to stop watching.
 */
export function watchScroll(
  host: Pick<HTMLElement, 'setAttribute' | 'removeAttribute'>,
  scroller: Scroller,
): () => void {
  const mark = () => {
    if (scroller.scrollTop > 0) host.setAttribute('data-scrolled', '');
    else host.removeAttribute('data-scrolled');
  };
  mark();
  scroller.addEventListener('scroll', mark, { passive: true });
  return () => scroller.removeEventListener('scroll', mark);
}
