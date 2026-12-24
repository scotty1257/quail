/*
 * Files dragged onto the page. A browser opens a file dropped where nothing takes it, in place of the page and of what
 * was typed there. Text needs no code: a text box takes it at the drop point, and nothing else reacts to it.
 */

/** Whether a drag carries files. While it is over the page only its types can be read, not the files. */
export function carriesFiles(data: Pick<DataTransfer, 'types'> | null): boolean {
  return data?.types.includes('Files') ?? false;
}

/**
 * Refuses files dropped anywhere the page does not take them (the message box does). Not for the desktop app, where
 * the main process cancels that navigation itself and opens a dropped folder from it (electron/main.ts).
 */
export function keepDroppedFilesOffPage(page: Pick<Window, 'addEventListener'>): void {
  const refuse = (e: DragEvent) => {
    if (e.defaultPrevented || !e.dataTransfer || !carriesFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'none';
  };
  page.addEventListener('dragover', refuse);
  page.addEventListener('drop', refuse);
}
