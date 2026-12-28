/*
 * Files and links dragged onto the page. A browser opens one dropped where nothing takes it, in place of the page and
 * of what was typed there. The message box takes what is dropped on it, and the composer gets the files dropped beside
 * it. A link there is refused: the page's own links can be dragged, so it is mostly a slip. Text alone needs no code: a
 * text box takes it at the drop point, and nothing else reacts to it.
 *
 * In the desktop app a file can be mentioned by its path (filemention.ts), so the whole window takes files for the
 * message box, and the box says what a drop would do (dropHint). A folder opens a conversation there instead.
 */

/** Whether a drag carries files. While it is over the page only its types can be read, not the files. */
export function carriesFiles(data: Pick<DataTransfer, 'types'> | null): boolean {
  return data?.types.includes('Files') ?? false;
}

/** Whether a drag is a link that would open where it is dropped: a text field takes its address instead. */
const opensLink = ({ target }: DragEvent, data: DataTransfer): boolean =>
  data.types.includes('text/uri-list') && !(target as Partial<Element> | null)?.closest?.(':read-write');

/** Whether a dropped item is a folder, known only once it is dropped. A package, such as Notes.app, is one too. */
export const isFolder = (item: DataTransferItem): boolean => item.webkitGetAsEntry()?.isDirectory ?? false;

/** Whether a drop is of folders and nothing else. */
function onlyFolders(data: DataTransfer): boolean {
  const files = [...data.items].filter((item) => item.kind === 'file');
  return files.length > 0 && files.every(isFolder);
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
 * How long the box goes on saying it with no word of the drag, in ms. A browser says where a drag is several times a
 * second, also while it is held still, but not always that it ended: its last element can have left the page.
 */
const HINT_LASTS_MS = 1500;

/** What the message box says while a drag is over the window; nothing at any other time, and nothing in a browser. */
export const dropHint = {
  get: (): string | undefined => hint,
  subscribe(fn: () => void): () => void {
    hintListeners.add(fn);
    return () => void hintListeners.delete(fn);
  },
};

let hint: string | undefined;
let hintTimer: ReturnType<typeof setTimeout> | undefined;
const hintListeners = new Set<() => void>();

function showHint(words: string | undefined): void {
  clearTimeout(hintTimer);
  if (words) hintTimer = setTimeout(() => showHint(undefined), HINT_LASTS_MS);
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
 * composer, or are refused where there is none, or a dialog (the image viewer) is over it. In the desktop app (`app`)
 * nothing has to be refused, since the main process never lets the window leave the page: what the composer doesn't
 * take is left to it, and it opens a dropped folder (electron/main.ts).
 */
export function catchDroppedFiles(
  page: Pick<Window, 'addEventListener' | 'document'>,
  o: { app?: boolean } = {},
): void {
  const taker = (e: DragEvent): Take | undefined => {
    if (page.document.querySelector('dialog[open]')) return undefined;
    return (e.target as Partial<Element> | null)?.closest?.(TERMINAL) ? undefined : composer;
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
    const take = taker(e);
    const dropped = e.type === 'drop';
    if (o.app) showHint(take && !dropped ? dropWords(data) : undefined);
    if (o.app && (!take || (dropped && onlyFolders(data)))) return;
    e.preventDefault();
    data.dropEffect = take ? 'copy' : 'none';
    if (dropped) take?.(data, e);
  };
  page.addEventListener('dragover', onDrag);
  page.addEventListener('drop', onDrag);
  // Out of the window, or into a mockup's frame, whose drags the page hears nothing of.
  page.addEventListener('dragleave', ({ relatedTarget }) => {
    if (!relatedTarget || (relatedTarget as Node).nodeName === 'IFRAME') showHint(undefined);
  });
}
