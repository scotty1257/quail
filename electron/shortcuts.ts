import type { DesktopCommand } from '../web/src/desktop';

/**
 * The app's system-wide shortcuts, which work while another app is in front. electron/main.ts registers them with
 * globalShortcut at launch (never in a smoke run) and lets them go on will-quit.
 */

/** What a global shortcut asks the front window to do, once the app has brought it forward. */
export type ShortcutCommand = Extract<DesktopCommand, { kind: 'focusComposer' | 'toggleDictation' }>['kind'];

/** A shortcut, in Electron's accelerator syntax, and the command it sends. */
export interface GlobalShortcut {
  accelerator: string;
  command: ShortcutCommand;
}

/**
 * Control+Option, which macOS and the common launchers leave free: Space brings Quail forward to its message box, D
 * does the same and starts or stops dictation there, as the mic button does.
 */
export const GLOBAL_SHORTCUTS: readonly GlobalShortcut[] = [
  { accelerator: 'Control+Option+Space', command: 'focusComposer' },
  { accelerator: 'Control+Option+D', command: 'toggleDictation' },
];

/**
 * Registers every shortcut to run its command and returns an engine.log line for each one that could not be
 * registered. globalShortcut.register returns false when another app holds the shortcut, and throws on one it can't
 * read; either way that shortcut is skipped and the app goes on.
 */
export function registerShortcuts(
  register: (accelerator: string, fn: () => void) => boolean,
  run: (command: ShortcutCommand) => void,
  at: Date,
): string[] {
  const notes: string[] = [];
  for (const { accelerator, command } of GLOBAL_SHORTCUTS) {
    let registered = false;
    try {
      registered = register(accelerator, () => run(command));
    } catch {
      registered = false;
    }
    if (!registered) notes.push(shortcutRefusedNote(accelerator, at));
  }
  return notes;
}

/** The engine.log line for a shortcut another app holds: which one, and how to get it back. */
export function shortcutRefusedNote(accelerator: string, at: Date): string {
  return (
    `--- ${at.toISOString()} The shortcut ${accelerator} is taken by another app, so Quail skipped it. ` +
    'Free it in that app or in System Settings ▸ Keyboard ▸ Keyboard Shortcuts, then open Quail again.\n'
  );
}
