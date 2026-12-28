/*
 * Files and links dragged onto the page. A browser opens one dropped where nothing takes it, in place of the page and
 * of what was typed there. The message box takes what is dropped on it, and the composer gets the files dropped beside
 * it. A link there is refused: the page's own links can be dragged, so it is mostly a slip. Text alone needs no code: a
 * text box takes it at the drop point, and nothing else reacts to it.
 *
 * In the desktop app a file can be mentioned by its path (filemention.ts), so the whole window takes files for the
 * message box, and the box says what a drop would do (dropHint). A folder by itself opens a conversation there instead.
 */

import { isPackage } from './desktop';

/** Whether a drag carries files. While it is over the page only its types can be read, not the files. */
export function carriesFiles(data: Pick<DataTransfer, 'types'> | null): boolean {
  return data?.types.includes('Files') ?? false;
}

/** Whether a drag is a link that would open where it is dropped: a text field takes its address instead. */
const opensLink = ({ target }: DragEvent, data: DataTransfer): boolean =>
  data.types.includes('text/uri-list') && !(target as Partial<Element> | null)?.closest?.(':read-write');

/** Whether a dropped item is a folder, known only once it is dropped. A package (isPackage) is one too. */
export const isFolder = (item: DataTransferItem): boolean => item.webkitGetAsEntry()?.isDirectory ?? false;

/** Whether a drop is one folder to open a conversation in: Chromium would open each of several, and a package is none. */
function isFolderToOpen(data: DataTransfer): boolean {
  const files = [...data.items].filter((item) => item.kind === 'file');
  return files.length === 1 && isFolder(files[0]) && !isPackage(files[0].webkitGetAsEntry()?.name ?? '');
}

/**
 * What the message box says of files over the window. A drag tells their types and nothing more, so where one has none
 * (main.go, a folder), or it lists nothing, both words stand.
 */
function dropWords(data: DataTransfer): string {
  const types = [...data.items].filter((item) => item.kind === 'file').map((item) => item.type);
  const pictures = types.filter((type) => type.startsWith('image/')).length;
  if (types.length > 0 && pictures === types.length) return 'Drop to attach';
  return types.length > 0 && pictures === 0 && !types.includes('') ? 'Drop to mention' : 'Drop to mention or attach';
}

/**
 * How long a drag counts as over the window with no word of it, in ms. A browser says where a drag is several times a
 * second, also while it is held still, but not always that it ended: its last element can have left the page.
 */
const DRAG_LASTS_MS = 1500;

/**
 * Marks the page while files are over the app's window: a mockup's frame then lets them through (app.css). The page
 * hears nothing of a drag over a frame, so what fell on one would go past every rule here.
 */
const FILES_OVER = 'data-files-over';

/** What the message box says while a drag is over the window; nothing at any other time, and nothing in a browser. */
export const dropHint = {
  get: (): string | undefined => hint,
  subscribe(fn: () => void): () => void {
    hintListeners.add(fn);
    return () => void hintListeners.delete(fn);
  },
};

let hint: string | undefined;
const hintListeners = new Set<() => void>();

function showHint(words: string | undefined): void {
  if (words === hint) return;
  hint = words;
  for (const fn of [...hintListeners]) fn();
}

/** What the composer on the page does with a drop, and with where it fell; none on a page without one. */
type Take = (data: DataTransfer, at: DragEvent) => void;
let composer: Take | undefined;

/** Hands files dropped beside the message box, and in the app on it too, to `take` until the returned function is called. */
export function takeDroppedFiles(take: Take): () => void {
  composer = take;
  return () => {
    if (composer !== take) return;
    composer = undefined;
    showHint(undefined);
  };
}

/** The app's terminal, which is no place to write a message. */
const TERMINAL = '.terminal-pane';

/**
 * Catches files and links dropped anywhere the page does not take them itself. A link is refused. Files go to the
 * composer, or are refused where there is none, or a dialog (the image viewer) is over it.
 *
 * In the desktop app (`app`) one folder is left to the main process, which opens a conversation in it
 * (electron/main.ts), wherever it falls; but not over what `holds` something of the owner's, such as the marks on an
 * open picture, which another page would close.
 */
export function catchDroppedFiles(
  page: Pick<Window, 'addEventListener' | 'document'>,
  o: { app?: boolean; holds?: () => boolean } = {},
): void {
  const taker = (e: DragEvent): Take | undefined => {
    if (page.document.querySelector('dialog[open]')) return undefined;
    return (e.target as Partial<Element> | null)?.closest?.(TERMINAL) ? undefined : composer;
  };
  let quiet: ReturnType<typeof setTimeout> | undefined;
  /** Shows that files are over the app's window, with what the message box says of them, or that none are. */
  const filesOver = (isOver: boolean, words?: string) => {
    clearTimeout(quiet);
    if (isOver) quiet = setTimeout(() => filesOver(false), DRAG_LASTS_MS);
    page.document.documentElement.toggleAttribute(FILES_OVER, isOver);
    showHint(words);
  };
  const onDrag = (e: DragEvent) => {
    const data = e.dataTransfer;
    if (e.defaultPrevented || !data) return;
    if (!carriesFiles(data)) {
      if (!opensLink(e, data)) return;
      e.preventDefault();
      data.dropEffect = 'none';
      return;
    }
    const isHeld = Boolean(o.app && o.holds?.());
    const take = isHeld ? undefined : taker(e);
    const isDropped = e.type === 'drop';
    if (o.app) filesOver(!isDropped, take && !isDropped ? dropWords(data) : undefined);
    if (o.app && !isHeld && isDropped && isFolderToOpen(data)) return;
    e.preventDefault();
    // In the app what is dragged may be a folder, which opens where nothing else is taken: 'none' would refuse it.
    data.dropEffect = take || (o.app && !isHeld) ? 'copy' : 'none';
    if (isDropped) take?.(data, e);
  };
  page.addEventListener('dragover', onDrag);
  page.addEventListener('drop', onDrag);
  if (!o.app) return;
  // Out of the window, or into a frame that did not let the drag through yet.
  page.addEventListener('dragleave', ({ relatedTarget }) => {
    if (!relatedTarget || (relatedTarget as Node).nodeName === 'IFRAME') filesOver(false);
  });
}
