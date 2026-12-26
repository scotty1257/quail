import { rankActions } from '../interaction/actionsearch';
import { descriptorFor } from '../interaction/commands';
import type { SelectItem } from './components';

/** The two actions that are keys of the terminal's own and have no command. */
export const EXPAND_KEY = 'ctrl+o';
export const REDRAW_KEY = 'ctrl+l';

/** One row of the action search (ctrl+p). `value` is the `/command` it runs, or one of the two keys. */
export interface TerminalAction extends SelectItem<string> {
  /** What to ask for before the command runs, which does nothing without words after its name. */
  asks?: string;
}

/** The command and what it does share the row with its name: with a line of their own, a 24-row window shows half. */
const row = (label: string, value: string, help: string): TerminalAction => ({
  label,
  value,
  hint: `${value} · ${help}`,
});

/**
 * Everything the action search lists: each of /help's `commands` by what it does, or by its `/name` when it is one of
 * the owner's own, and the keys that have no command. `words` says what an own command waits for, by its name
 * (ownWords).
 */
export function terminalActions(commands: [string, string][], words: ReadonlyMap<string, string>): TerminalAction[] {
  const listed = commands.map(([name, help]): TerminalAction => {
    const builtin = descriptorFor(name);
    if (builtin) return { ...row(builtin.title, name, help), asks: builtin.needsWords };
    return { label: name, value: name, hint: help, asks: words.get(name) };
  });
  return [
    ...listed,
    row('Expand or fold details', EXPAND_KEY, 'show code, thinking and tool output in full, or folded'),
    row('Redraw the screen', REDRAW_KEY, 'draw everything again'),
  ];
}

/** The rows that hold every word typed, those with the words in their name first: what the list shows for a search. */
export const searchActions = (items: SelectItem<string>[], typed: string): SelectItem<string>[] =>
  rankActions(items, typed, ({ label, hint = '' }) => ({ name: label, about: hint }));
