/**
 * The words of the status line's icons, kept out of React so tests can call them: mode, model and thinking are small
 * icons, so each says its current value in its accessible name and in its tooltip, the only places it is written.
 */
import { THINK_BUSY_TIP } from './thinkmenu';

/** The mode icon's name and tooltip: "Mode: code". */
export const modeLabel = (mode: string): string => `Mode: ${mode}`;

/** The model button's name, by the model's short name: "Model: Ornith 1.5 35B-A3B". */
export const modelLabel = (name: string): string => `Model: ${name}`;

/** The Thinking button's tooltip: its name ("Thinking: Low"), then what the menu does, or why it waits. */
export function thinkTip(label: string, busy: boolean): string {
  return `${label} · ${busy ? THINK_BUSY_TIP : 'Choose how much the model thinks'}`;
}
