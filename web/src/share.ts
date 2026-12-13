/**
 * The Share menu's logic, apart from the page: which rows it offers, what each row does with a document, and how a
 * document from the engine or from a `save` effect is checked before the page saves it. The views
 * (views/ShareMenu.tsx) only draw the menu and hand it the browser.
 *
 * The documents themselves come from src/interaction/share.ts, the module the terminal's `/export` and `/copy html`
 * use, so a file shared from the page is the file the terminal writes.
 */
import {
  answerFile,
  SHARE_EXTENSION,
  SHARE_MIME,
  type SharedFile,
  type ShareFormat,
  type ShareSource,
} from '../../src/interaction/share';

export type { SharedFile, ShareFormat, ShareSource };

/** One row of the Share menu. */
export type ShareAction = 'copyMarkdown' | 'downloadMarkdown' | 'downloadHtml' | 'shareSheet';

export interface ShareItem {
  id: ShareAction;
  label: string;
}

const ALWAYS: ShareItem[] = [
  { id: 'copyMarkdown', label: 'Copy as Markdown' },
  { id: 'downloadMarkdown', label: 'Download Markdown' },
  { id: 'downloadHtml', label: 'Download HTML' },
];

/** The menu's rows: copy and the two downloads always, and Share… only where the system can be handed a file. */
export function shareItems(canShareFiles: boolean): ShareItem[] {
  return canShareFiles ? [...ALWAYS, { id: 'shareSheet', label: 'Share…' }] : ALWAYS;
}

/** The parts of `navigator` the share sheet needs. Most desktop browsers have neither. */
export interface ShareNavigator {
  canShare?: (data: { files: File[] }) => boolean;
  share?: (data: { files: File[]; title?: string }) => Promise<void>;
}

/** A shared document as the File the system's share sheet takes. */
export function asFile(file: SharedFile): File {
  return new File([file.text], file.name, { type: file.mime });
}

/**
 * Whether the system's share sheet would take the web page this menu sends. It asks `navigator.canShare` about a
 * real HTML file, since a browser may share text but no files, or files of other types; a browser that can't be
 * asked, or that throws, can't share.
 */
export function canShareFiles(nav: ShareNavigator | undefined): boolean {
  if (typeof nav?.canShare !== 'function' || typeof nav.share !== 'function') return false;
  try {
    return nav.canShare({ files: [asFile({ name: 'quail.html', mime: SHARE_MIME.html, text: '' })] }) === true;
  } catch {
    return false;
  }
}

/** What a Share menu shares: one answer or the whole conversation, as Markdown to copy or as a file. */
export interface ShareTarget {
  /** The Markdown that Copy as Markdown puts on the clipboard. */
  markdown(): Promise<string>;
  /** The document as a file, for a download or the share sheet. */
  file(format: ShareFormat): Promise<SharedFile>;
}

/** What the menu needs from the browser, so its logic runs in a test without one. */
export interface ShareBrowser {
  /** The text may still be on its way: a browser can start the write inside the click and fill it in after. */
  copy(text: Promise<string>): Promise<void>;
  download(file: SharedFile): void;
  share(file: SharedFile): Promise<void>;
}

/** Carries out one row of the menu. Share… sends the web page, the form made to be opened by someone else. */
export async function runShare(action: ShareAction, target: ShareTarget, browser: ShareBrowser): Promise<void> {
  switch (action) {
    case 'copyMarkdown':
      return browser.copy(target.markdown());
    case 'downloadMarkdown':
      return browser.download(await target.file('markdown'));
    case 'downloadHtml':
      return browser.download(await target.file('html'));
    case 'shareSheet':
      return browser.share(await target.file('html'));
  }
}

/**
 * One answer of the transcript as a share target. Copy as Markdown is the answer as it was written, as `/copy` copies
 * it; the files are the document `/copy html` makes, holding that answer and nothing else. They are built here from
 * the Markdown the page shows, not asked of the engine by position: the engine may have summarised its own copy of
 * the conversation since, and the owner must send the answer they are looking at.
 */
export function answerTarget(markdown: string, source: ShareSource, now: () => Date = () => new Date()): ShareTarget {
  return {
    markdown: async () => markdown,
    file: async (format) => answerFile(markdown, source, format, now()),
  };
}

/** Asks the engine for something; the page's connection, or a test's stand-in. */
export type ShareRequest = (
  method: 'session.share',
  params: { sessionId: string; format: ShareFormat },
) => Promise<Record<string, unknown>>;

/**
 * The whole conversation as a share target. The page holds the transcript's rows, not the messages, so the engine
 * builds the document (`session.share`), the same way `/export` does.
 */
export function conversationTarget(request: ShareRequest, sessionId: string): ShareTarget {
  const file = async (format: ShareFormat) => engineFile(await request('session.share', { sessionId, format }), format);
  return { markdown: async () => (await file('markdown')).text, file };
}

/**
 * The document in a `session.share` reply, checked before the page saves it: it must be text of the format asked
 * for, under a plain file name with that format's extension. Anything else is refused, never saved as it came.
 */
export function engineFile(result: Record<string, unknown>, format: ShareFormat): SharedFile {
  const { name, mime, text } = result;
  if (typeof text !== 'string' || mime !== SHARE_MIME[format] || typeof name !== 'string' || !isPlainName(name, format))
    throw new Error('The engine sent a document this page could not read. Reload the page and try again.');
  return { name, mime, text };
}

function isPlainName(name: string, format: ShareFormat): boolean {
  return /^[\w.-]{1,120}$/.test(name) && !name.startsWith('.') && name.endsWith(SHARE_EXTENSION[format]);
}

/**
 * The file a `save` effect asks the page to download (`/export` typed in the composer). The command names a path on
 * the engine's side; a download has only a name, so the folders are dropped. The type is the effect's when it is one
 * the page shares, Markdown when it gives none (an engine from before `/export html`), and plain text otherwise, so
 * an unknown type is never opened as a page.
 */
export function savedFile(effect: { name?: string; mime?: string; text: string }): SharedFile {
  const mime =
    effect.mime === undefined
      ? SHARE_MIME.markdown
      : Object.values(SHARE_MIME).includes(effect.mime)
        ? effect.mime
        : 'text/plain';
  const fallback = mime === SHARE_MIME.html ? 'quail.html' : 'quail.md';
  const last = (effect.name ?? '').split(/[\\/]/).pop()?.trim() ?? '';
  return { name: last && last !== '.' && last !== '..' ? last : fallback, mime, text: effect.text };
}

/** Whether a failed share was the owner closing the share sheet, which is not an error to show. */
export function isShareCancel(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** The Share button's accessible name, which says "Copied" for a moment after Copy as Markdown. */
export function shareLabel(what: 'answer' | 'conversation', copied: boolean): string {
  if (copied) return 'Copied';
  return what === 'answer' ? 'Share this answer' : 'Share this conversation';
}
