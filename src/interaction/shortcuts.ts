/**
 * The page's and the app's keys, in one table: the shortcuts sheet (web/src/views/Shortcuts.tsx) draws it, and the
 * engine's /help prints the page's part of it. The terminal has keys of its own (slash/general.ts), and a map or a
 * chart says its own when it gets the keyboard. A shortcut of the app's menu has its row here too, Electron's own items
 * included, and so has all that a key does to an open image: test/web-shortcuts.test.ts holds them to it.
 */

/** A shortcut and what it does. */
export interface Shortcut {
  /** The keys joined by `+`, as Astryx's Kbd reads them: `mod` is ⌘ on an Apple keyboard and Ctrl on any other. */
  keys: string;
  /** What it does, as a phrase that starts with a verb. */
  does: string;
  /** Only the app has it: a browser has another use for the key, or nothing to do with it. */
  app?: true;
}

/** The shortcuts of one place, or for one purpose. */
export interface ShortcutGroup {
  name: string;
  rows: readonly Shortcut[];
}

/** The four arrow keys, where any of them will do. */
const ARROWS = 'up+down+left+right';

/** The shortcuts of the page and the app, in the order the sheet lists them. */
export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    name: 'Message box',
    rows: [
      { keys: 'enter', does: 'Send, or queue while a reply runs' },
      { keys: 'shift+enter', does: 'Start a new line' },
      { keys: 'mod+enter', does: 'Send from inside a code block' },
      { keys: 'up', does: 'Bring back a message you sent or queued, when the box is empty' },
      { keys: '/', does: 'List the commands' },
      { keys: '@', does: 'Attach a file or folder' },
      { keys: 'tab', does: 'Complete a command or a path' },
      { keys: 'shift+tab', does: 'Change between ask first, auto and plan mode' },
      { keys: 'escape', does: 'Stop the reply' },
      { keys: 'mod+.', does: 'Stop the reply from anywhere in the window', app: true },
    ],
  },
  {
    name: 'When Quail asks to do something',
    rows: [
      { keys: 'mod+enter', does: 'Allow it once' },
      { keys: 'escape', does: 'Decline it' },
    ],
  },
  {
    name: 'Getting around',
    rows: [
      { keys: 'mod+p', does: 'Find any action' },
      { keys: 'mod+/', does: 'Show or hide this list', app: true },
      { keys: 'ctrl+mod+s', does: 'Hide or show the sidebar', app: true },
      { keys: 'mod+[', does: 'Go back a page', app: true },
      { keys: 'mod+]', does: 'Go forward a page', app: true },
      { keys: 'alt+mod+up', does: 'Open the conversation above in the sidebar', app: true },
      { keys: 'alt+mod+down', does: 'Open the conversation below in the sidebar', app: true },
      { keys: 'mod+f', does: 'Find in this page', app: true },
      { keys: 'mod+g', does: 'Go to the next match', app: true },
      { keys: 'shift+mod+g', does: 'Go to the match before', app: true },
      { keys: 'mod+,', does: 'Open Settings', app: true },
    ],
  },
  {
    name: 'Conversations page',
    rows: [
      { keys: '/', does: 'Search your conversations' },
      { keys: 'up', does: 'Move an open preview to the conversation above' },
      { keys: 'down', does: 'Move an open preview to the conversation below' },
    ],
  },
  {
    name: 'Windows, folders and files',
    rows: [
      { keys: 'mod+n', does: 'Start a new conversation', app: true },
      { keys: 'shift+mod+n', does: 'Open a new window', app: true },
      { keys: 'mod+o', does: 'Open a folder', app: true },
      { keys: 'alt+mod+o', does: 'Open a Markdown file', app: true },
      { keys: 'mod+s', does: 'Save the Markdown file', app: true },
      { keys: 'shift+mod+r', does: 'Reveal the conversation’s folder in Finder', app: true },
      { keys: 'mod+r', does: 'Reload the page', app: true },
    ],
  },
  {
    name: 'The window and the app',
    rows: [
      { keys: 'mod+plus', does: 'Make everything larger', app: true },
      { keys: 'mod+-', does: 'Make everything smaller', app: true },
      { keys: 'mod+0', does: 'Go back to actual size', app: true },
      { keys: 'ctrl+mod+f', does: 'Enter or leave full screen', app: true },
      { keys: 'mod+m', does: 'Minimize the window', app: true },
      { keys: 'mod+w', does: 'Close the window', app: true },
      { keys: 'mod+h', does: 'Hide Quail', app: true },
      { keys: 'alt+mod+h', does: 'Hide the other apps', app: true },
      { keys: 'mod+q', does: 'Quit Quail', app: true },
    ],
  },
  {
    name: 'Text',
    rows: [
      { keys: 'mod+z', does: 'Undo the last edit', app: true },
      { keys: 'shift+mod+z', does: 'Redo what you undid', app: true },
      { keys: 'mod+x', does: 'Cut the selected text', app: true },
      { keys: 'mod+c', does: 'Copy the selected text', app: true },
      { keys: 'mod+v', does: 'Paste what you copied', app: true },
      { keys: 'alt+shift+mod+v', does: 'Paste it without its formatting', app: true },
      { keys: 'mod+a', does: 'Select all the text', app: true },
    ],
  },
  {
    name: 'Changes and terminal',
    rows: [
      { keys: 'ctrl+shift+g', does: 'Show or hide the changes', app: true },
      { keys: 'ctrl+`', does: 'Show or hide the terminal', app: true },
      { keys: 'mod+k', does: 'Clear the terminal', app: true },
      { keys: 'shift+mod+a', does: 'Attach what the terminal shows to your message', app: true },
    ],
  },
  {
    name: 'An open image',
    rows: [
      { keys: 'plus', does: 'Zoom in' },
      { keys: '-', does: 'Zoom out' },
      { keys: '0', does: 'Switch between fitting the window and actual size' },
      { keys: ARROWS, does: 'Move a zoomed image, or the area you are placing' },
      { keys: `shift+${ARROWS}`, does: 'Move a zoomed image further, or resize the area' },
      { keys: 'enter', does: 'Place text, a crop or a blacked-out area, then keep it' },
      { keys: 'mod+z', does: 'Take back a mark' },
      { keys: 'shift+mod+z', does: 'Put a mark back' },
      { keys: 'escape', does: 'Drop what you are placing, or close the image' },
    ],
  },
  {
    name: 'From any app on this Mac',
    rows: [
      { keys: 'ctrl+alt+space', does: 'Bring Quail forward to its message box', app: true },
      { keys: 'ctrl+alt+d', does: 'Bring Quail forward and start or stop dictation', app: true },
    ],
  },
];

/** The shortcuts that work here: all of them in the app, and in a browser those of the page, with no empty group. */
export function shortcutGroups(app: boolean): readonly ShortcutGroup[] {
  if (app) return SHORTCUT_GROUPS;
  return SHORTCUT_GROUPS.map(({ name, rows }) => ({ name, rows: rows.filter((r) => !r.app) })).filter(
    (g) => g.rows.length > 0,
  );
}

/** How /help writes a key that is not written as its name; an @ is typed with the path after it. */
const WRITTEN: Record<string, string> = { mod: 'cmd', escape: 'esc', up: '↑', down: '↓', plus: '+', '@': '@path' };

const written = (keys: string): string =>
  keys
    .replace(ARROWS, 'arrows')
    .split('+')
    .map((key) => WRITTEN[key] ?? key)
    .join('+');

/** `Send, or queue` as it reads after its key in a run of them. */
const lowered = (does: string): string => `${does.charAt(0).toLowerCase()}${does.slice(1)}`;

/**
 * The page's shortcuts as /help lists them for a client of the engine: a Markdown item for each group. The engine does
 * not know a browser from the app, so the app's own keys are left out and the last line says where they are.
 */
export const PAGE_SHORTCUTS: readonly string[] = [
  ...shortcutGroups(false).map(
    ({ name, rows }) => `- ${name}: ${rows.map((r) => `\`${written(r.keys)}\` ${lowered(r.does)}`).join(' · ')}`,
  ),
  '- **Send now** beside a waiting message sends it in after the current step · drag an image in or paste one to attach it',
  '- **Keyboard shortcuts** in `cmd+p` shows these as a list, with the app’s own keys when you are in Quail.app',
];
