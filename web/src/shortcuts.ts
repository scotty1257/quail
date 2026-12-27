/**
 * Opens the shortcuts sheet (views/Shortcuts.tsx), or closes it, from the app's Help menu and from the action search:
 * neither of them holds the sheet.
 */

/** What is asked of the sheet: `show` leaves one that is open as it is, where `toggle` closes it. */
export type SheetAsk = 'toggle' | 'show';

const sheets = new Set<(ask: SheetAsk) => void>();

/** Opens the sheet, or closes it when it is open and `ask` is to toggle it. */
export function askShortcuts(ask: SheetAsk): void {
  for (const sheet of sheets) sheet(ask);
}

/** Listens for askShortcuts; the returned function stops listening. */
export function onShortcuts(sheet: (ask: SheetAsk) => void): () => void {
  sheets.add(sheet);
  return () => {
    sheets.delete(sheet);
  };
}
