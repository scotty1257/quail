/** Home's pickers: which ones a mode shows, and what choosing a mode does to the project already chosen. */

/** A conversation's kind, as the Mode picker offers it. */
export type Mode = 'chat' | 'code' | 'work' | 'ask';

/**
 * The Mode picker's choices, in the order it lists them. Each one's description is the muted line under its name in
 * the menu: the modes differ in what quail may touch, which the names alone don't say.
 */
export const MODES: { value: Mode; label: string; description: string }[] = [
  { value: 'chat', label: 'Chat', description: 'Talk things through; no files.' },
  { value: 'code', label: 'Code', description: 'Edit files and run commands in a project.' },
  { value: 'work', label: 'Work', description: 'Documents and research in a folder.' },
  { value: 'ask', label: 'Ask', description: 'One answer, then done.' },
];

/** Whether a value the engine sent names a mode the page knows; anything else is not shown as one. */
export function isMode(value: unknown): value is Mode {
  return MODES.some((m) => m.value === value);
}

/**
 * The mode an element says it is in (data-mode), which the stylesheet gives that mode's colour. Undefined for one the
 * page does not know, or before the engine has said: no attribute, so the accents stay plum.
 */
export function shownMode(value: unknown): Mode | undefined {
  return isMode(value) ? value : undefined;
}

/**
 * Whether a mode works in a project. Code and Work do (work is code's project, approvals and auto mode, for
 * documents and research); a chat and a question open in the server's first folder.
 */
export function showsProject(mode: Mode): boolean {
  return mode === 'code' || mode === 'work';
}

/** What home's pickers hold: the mode and the chosen project's folder ('' for none). */
export interface Picked {
  mode: Mode;
  project: string;
}

/**
 * The project a conversation started now opens in: the chosen one when the mode has a project, else none. The mode
 * decides, not only the picker: the desktop app's folder dialog can answer after the mode has changed.
 */
export function projectFor(picked: Picked): string {
  return showsProject(picked.mode) ? picked.project : '';
}

/**
 * The pickers after the owner chooses a mode. A mode without a project drops the one chosen, so a chat started after
 * a look at Code or Work does not quietly open in that project's folder with no picker left to show it.
 */
export function pickMode(picked: Picked, mode: Mode): Picked {
  return { mode, project: showsProject(mode) ? picked.project : '' };
}
