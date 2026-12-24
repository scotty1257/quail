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
import { visibleText } from '../../src/interaction/text';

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

/** Everything a Share menu can hand over, made before a row is chosen: the Markdown to copy and the two files. */
export interface ShareDocuments {
  /** What Copy as Markdown puts on the clipboard. */
  markdown: string;
  markdownFile: SharedFile;
  htmlFile: SharedFile;
}

/** What a Share menu shares: one answer or the whole conversation. */
export interface ShareTarget {
  documents(): Promise<ShareDocuments>;
}

/**
 * A target's documents, asked for when the menu opens, not when a row is chosen. A browser lets a page copy or open
 * the share sheet only inside the tap that asked for it, and Safari counts a round trip to the engine as leaving the
 * tap; with the documents already here, the row acts at once.
 */
export interface PreparedShare {
  /** The documents once they have arrived; undefined while they are on their way, and after a failure. */
  settled(): ShareDocuments | undefined;
  /** Whether making the documents failed, so the next opening of the menu asks again. */
  failed(): boolean;
  /** The documents, or the failure with the engine's own sentence. */
  documents: Promise<ShareDocuments>;
}

/** Starts making a target's documents and keeps the result. */
export function prepareShare(target: ShareTarget): PreparedShare {
  let ready: ShareDocuments | undefined;
  let failed = false;
  const documents = target.documents();
  documents.then(
    (d) => {
      ready = d;
    },
    () => {
      failed = true;
    },
  );
  return { settled: () => ready, failed: () => failed, documents };
}

/**
 * One menu's prepared documents, kept while what it shares stays the same. `version` is anything that changes when
 * the shared text does (the conversation's last frame, an answer's Markdown): a new version, or a failure, makes the
 * next call start again, so the menu never hands over a conversation as it was a turn ago.
 */
export class ShareCache {
  private held?: { version: unknown; share: PreparedShare };

  get(version: unknown, target: ShareTarget): PreparedShare {
    if (!this.held || this.held.version !== version || this.held.share.failed())
      this.held = { version, share: prepareShare(target) };
    return this.held.share;
  }
}

/** What the menu needs from the browser, so its logic runs in a test without one. */
export interface ShareBrowser {
  /** A promise when the text is still on its way: a browser can start the write inside the tap and fill it in after. */
  copy(text: string | Promise<string>): Promise<void>;
  download(file: SharedFile): void;
  share(file: SharedFile): Promise<void>;
}

/**
 * Carries out one row of the menu. With the documents already here the browser is called before this returns, inside
 * the tap; otherwise it is called when they arrive. Share… sends the web page, the form made to be opened by someone
 * else.
 */
export function runShare(action: ShareAction, prepared: PreparedShare, browser: ShareBrowser): Promise<void> {
  const ready = prepared.settled();
  if (ready) return act(action, ready, browser);
  if (action === 'copyMarkdown') {
    // Should the documents fail, the owner is told why in the engine's words, not the browser's "write failed".
    return browser.copy(prepared.documents.then((d) => d.markdown)).catch(async (e: unknown) => {
      await prepared.documents;
      throw e;
    });
  }
  return prepared.documents.then((d) => act(action, d, browser));
}

async function act(action: ShareAction, d: ShareDocuments, browser: ShareBrowser): Promise<void> {
  switch (action) {
    case 'copyMarkdown':
      return browser.copy(d.markdown);
    case 'downloadMarkdown':
      return browser.download(d.markdownFile);
    case 'downloadHtml':
      return browser.download(d.htmlFile);
    case 'shareSheet':
      return browser.share(d.htmlFile);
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
    documents: async () => {
      const date = now();
      return {
        markdown,
        markdownFile: answerFile(markdown, source, 'markdown', date),
        htmlFile: answerFile(markdown, source, 'html', date),
      };
    },
  };
}

/** Asks the engine for something; the page's connection, or a test's stand-in. */
export type ShareRequest = (
  method: 'session.share',
  params: { sessionId: string; format: ShareFormat },
) => Promise<Record<string, unknown>>;

/**
 * The whole conversation as a share target. The page holds the transcript's rows, not the messages, so the engine
 * builds both documents (`session.share`), the same way `/export` does. Copy as Markdown copies the Markdown file's
 * text.
 */
export function conversationTarget(request: ShareRequest, sessionId: string): ShareTarget {
  const file = async (format: ShareFormat) => engineFile(await request('session.share', { sessionId, format }), format);
  return {
    documents: async () => {
      const [markdownFile, htmlFile] = await Promise.all([file('markdown'), file('html')]);
      return { markdown: markdownFile.text, markdownFile, htmlFile };
    },
  };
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

/** Extensions a browser or a desktop opens as a document that can run script, whatever its type says. */
const OPENS_AS_PAGE = /\.(html?|xhtml|svg)$/i;

/** What a file of each saved type must end with, when its name would otherwise say something else. */
const SAVED_EXTENSION: Record<string, string> = { 'text/markdown': '.md', 'text/plain': '.txt' };

/**
 * The file a `save` effect asks the page to download (`/export` typed in the composer). The type is the effect's
 * when it is one the page shares, Markdown when it gives none (an engine from before `/export html`), and plain text
 * otherwise, so an unknown type is never opened as a page.
 *
 * The name is made to agree with the type, because the name is what decides how the saved file opens. The command
 * names a path on the engine's side and a download has only a name, so the folders go; what can't be seen goes too
 * (visibleText: U+202E makes `gpj.html` read as an image). A web page ends in `.html`; anything else whose name ends in a
 * page's extension gets its own extension after it. A name with nothing left, or only dots, becomes `quail`.
 */
export function savedFile(effect: { name?: string; mime?: string; text: string }): SharedFile {
  const mime =
    effect.mime === undefined
      ? SHARE_MIME.markdown
      : Object.values(SHARE_MIME).includes(effect.mime)
        ? effect.mime
        : 'text/plain';
  const isPage = mime === SHARE_MIME.html;
  const last = (effect.name ?? '').split(/[\\/]/).pop() ?? '';
  const clean = visibleText(last, '').trim();
  if (clean === '' || /^\.+$/.test(clean)) return { name: isPage ? 'quail.html' : 'quail.md', mime, text: effect.text };
  const name = isPage
    ? /\.html$/i.test(clean)
      ? clean
      : `${clean}.html`
    : OPENS_AS_PAGE.test(clean)
      ? `${clean}${SAVED_EXTENSION[mime]}`
      : clean;
  return { name, mime, text: effect.text };
}

/** Whether a failed share was the owner closing the share sheet, which is not an error to show. */
export function isShareCancel(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError';
}

/** What the conversation's Share button says while a turn runs: the engine would refuse, since the answer isn't whole. */
export const SHARE_BUSY = 'Wait for the answer to finish, then share.';

/** The Share button's accessible name: what it shares, or why it can't yet. */
export function shareLabel(what: 'answer' | 'conversation', busy = false): string {
  if (busy) return SHARE_BUSY;
  return what === 'answer' ? 'Share this answer' : 'Share this conversation';
}

/** What the menu's live region says, so a screen reader hears that Copy as Markdown worked. */
export function shareAnnouncement(copied: boolean): string {
  return copied ? 'Copied' : '';
}
