import { describe, expect, it } from 'vitest';
import { keepDroppedFilesOffPage } from '../web/src/filedrop';

/** A drag event as a browser sends one, as far as the page reads it. */
function dragged(type: 'dragover' | 'drop', types: string[]): DragEvent {
  const e = new Event(type, { cancelable: true });
  return Object.assign(e, { dataTransfer: { types, dropEffect: 'copy' } }) as unknown as DragEvent;
}

describe('a file dropped on the page outside the message box', () => {
  const page = new EventTarget();
  keepDroppedFilesOffPage(page as unknown as Window);

  it('is refused, so the browser does not open it in place of the conversation', () => {
    for (const type of ['dragover', 'drop'] as const) {
      const e = dragged(type, ['Files']);
      page.dispatchEvent(e);
      expect(e.defaultPrevented).toBe(true);
      expect(e.dataTransfer?.dropEffect).toBe('none');
    }
  });

  it('is left alone where the page takes it, and so is dragged text', () => {
    const taken = dragged('dragover', ['Files']);
    taken.preventDefault();
    page.dispatchEvent(taken);
    expect(taken.dataTransfer?.dropEffect).toBe('copy');
    const text = dragged('drop', ['text/plain']);
    page.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
  });
});
