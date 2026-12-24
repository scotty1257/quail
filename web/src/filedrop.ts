/*
 * Files dragged onto the page. A browser opens a file dropped where nothing takes it, in place of the page and of what
 * was typed there. The message box takes what is dropped on it, and the composer gets what is dropped beside it. Text
 * alone needs no code: a text box takes it at the drop point, and nothing else reacts to it.
 */

/** Whether a drag carries files. While it is over the page only its types can be read, not the files. */
export function carriesFiles(data: Pick<DataTransfer, 'types'> | null): boolean {
  return data?.types.includes('Files') ?? false;
}

/** Whether one of a drag's files is a picture, by its type: a browser tells that much before the drop. */
const carriesPicture = (data: DataTransfer): boolean =>
  [...data.items].some((item) => item.kind === 'file' && item.type.startsWith('image/'));

/** The composer on the page, as what it does with a drop; none on a page without one. */
let composer: ((data: DataTransfer) => void) | undefined;

/** Hands files dropped beside the message box to `take`, until the returned function is called. */
export function takeDroppedFiles(take: (data: DataTransfer) => void): () => void {
  composer = take;
  return () => {
    if (composer === take) composer = undefined;
  };
}

/**
 * Catches files dropped anywhere the page does not take them itself: they go to the composer, or are refused where
 * there is none, or a dialog (the image viewer) is over it. In the desktop app (`app`) the main process cancels the
 * browser's navigation and opens a dropped folder from it (electron/main.ts), so there only pictures are caught.
 */
export function catchDroppedFiles(
  page: Pick<Window, 'addEventListener' | 'document'>,
  o: { app?: boolean } = {},
): void {
  const onDrag = (e: DragEvent) => {
    const data = e.dataTransfer;
    if (e.defaultPrevented || !data || !carriesFiles(data)) return;
    const take = page.document.querySelector('dialog[open]') ? undefined : composer;
    if (o.app && !(take && carriesPicture(data))) return;
    e.preventDefault();
    data.dropEffect = take ? 'copy' : 'none';
    if (e.type === 'drop') take?.(data);
  };
  page.addEventListener('dragover', onDrag);
  page.addEventListener('drop', onDrag);
}
