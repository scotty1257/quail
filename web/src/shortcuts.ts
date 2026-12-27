/**
 * Opens the shortcuts sheet (views/Shortcuts.tsx), or closes it, from the app's Help menu and from the action search:
 * neither of them holds the sheet.
 */

const toggles = new Set<() => void>();

/** Opens the sheet, or closes it when it is open. */
export function toggleShortcuts(): void {
  for (const toggle of toggles) toggle();
}

/** Listens for toggleShortcuts; the returned function stops listening. */
export function onToggleShortcuts(toggle: () => void): () => void {
  toggles.add(toggle);
  return () => {
    toggles.delete(toggle);
  };
}
