/** What the composer knows when a key goes down. */
export interface ComposerState {
  text: string;
  /** A turn is running: Enter queues instead of sending. */
  busy: boolean;
  /** The open menu: the slash commands, the @ file paths, or none. */
  menu: 'none' | 'commands' | 'files';
}

export type ComposerAction =
  | { type: 'none' }
  | { type: 'send' }
  | { type: 'queue' }
  | { type: 'newline' }
  | { type: 'recall' }
  | { type: 'openCommands' }
  | { type: 'pick' }
  | { type: 'closeMenu' };

/**
 * What a key does in the composer, as the terminal does it: Enter sends (or queues while a turn runs), Shift+Enter is
 * a new line, Enter while an input method is composing belongs to the input method, `/` on an empty line opens the
 * command list, and Up on an empty line while a turn runs brings back the last queued message. Pure, so the tests
 * call it without a browser.
 */
export function composerKey(
  e: { key: string; shiftKey: boolean; composing: boolean },
  state: ComposerState,
): ComposerAction {
  if (e.composing) return { type: 'none' };
  if (state.menu !== 'none') {
    if (e.key === 'Escape') return { type: 'closeMenu' };
    if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') return { type: 'pick' };
  }
  if (e.key === 'Enter') {
    if (e.shiftKey) return { type: 'newline' };
    if (state.text.trim() === '') return { type: 'none' };
    return { type: state.busy ? 'queue' : 'send' };
  }
  if (e.key === '/' && state.text === '') return { type: 'openCommands' };
  if (e.key === 'ArrowUp' && state.text === '' && state.busy) return { type: 'recall' };
  return { type: 'none' };
}

export interface CommandEntry {
  name: string;
  aliases: string[];
  help: string;
}

/** The commands whose name or an alias starts with what was typed, in list order; nothing unless it starts with `/`. */
export function commandMatches(list: CommandEntry[], typed: string): CommandEntry[] {
  if (!typed.startsWith('/')) return [];
  const word = typed.split(/\s/)[0].toLowerCase();
  return list.filter((c) => [c.name, ...c.aliases].some((n) => n.toLowerCase().startsWith(word)));
}

/**
 * The @ mention the caret is in: where it starts and what has been typed after the @. Undefined when the caret is not
 * in one; an @ inside a word (an email address) is not a mention.
 */
export function mentionAt(text: string, caret: number): { start: number; prefix: string } | undefined {
  const before = text.slice(0, caret);
  const match = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!match) return undefined;
  return { start: before.length - match[2].length - 1, prefix: match[2] };
}

/**
 * For a menu's onMouseDown: stops the press from moving focus off the message box. Without it, choosing a row blurs
 * the textarea, which on a phone hides the keyboard and shows it again when the click refocuses the box. The click
 * still happens, and the arrow keys never left the box.
 */
export function holdFocus(e: { preventDefault: () => void }): void {
  e.preventDefault();
}
