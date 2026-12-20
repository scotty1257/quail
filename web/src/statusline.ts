/**
 * The words of the status line's icons, kept out of React so tests can call them: mode, model and thinking are small
 * icons, so each says its current value in its accessible name and in its tooltip, the only places it is written.
 */
import { labOf, type ModelChoice } from '../../src/interaction/models';
import { THINK_BUSY_TIP } from './thinkmenu';

/** The mode icon's name and tooltip: "Mode: code". */
export const modeLabel = (mode: string): string => `Mode: ${mode}`;

/** The model button's name, by the model's short name: "Model: Ornith 1.5 35B-A3B". */
export const modelLabel = (name: string): string => `Model: ${name}`;

/**
 * The lab of the model `id`, whose mark is the model button's icon: its catalogue's lab when `models` holds the model,
 * else one read from the id, since the catalogue is read only once a model menu opens.
 */
export function modelLab(id: string, models?: readonly Pick<ModelChoice, 'id' | 'lab'>[]): string {
  return models?.find((m) => m.id === id)?.lab ?? labOf(id);
}

/** The Thinking button's tooltip: its name ("Thinking: Low"), then what the menu does, or why it waits. */
export function thinkTip(label: string, busy: boolean): string {
  return `${label} · ${busy ? THINK_BUSY_TIP : 'Choose how much the model thinks'}`;
}
