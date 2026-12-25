/**
 * The Thinking menu's own logic, kept out of React so tests can call it: which items the conversation's model offers,
 * which is current, how many dots its icon fills, and the command a pick sends. The engine decides the levels
 * (`status.changed.thinkLevels`); the page offers those and no others.
 */
import type { StatusLine, ThinkLevel } from './store';

/** One row of the Thinking menu. */
export interface ThinkItem {
  level: ThinkLevel;
  label: string;
  current: boolean;
}

const LABELS: Record<ThinkLevel, string> = { off: 'Off', low: 'Low', medium: 'Medium', high: 'High' };

/** The level the status line's `think` stands for: `true` is the old on switch, which means high. */
function currentLevel(think: StatusLine['think']): ThinkLevel {
  if (think === undefined || think === false) return 'off';
  return think === true ? 'high' : think;
}

/**
 * The menu's rows, in the engine's scale order. A model that takes only off and high has a plain switch, so its high
 * reads "On". No levels, or an empty list, gives no rows: the menu is hidden and the model's old badge stands.
 */
export function thinkItems(status: Pick<StatusLine, 'think' | 'thinkLevels'>): ThinkItem[] {
  const levels = status.thinkLevels ?? [];
  const current = currentLevel(status.think);
  const isSwitch = levels.length === 2 && levels[0] === 'off' && levels[1] === 'high';
  return levels.map((level) => ({
    level,
    label: isSwitch && level === 'high' ? 'On' : LABELS[level],
    current: level === current,
  }));
}

/** How many of the three dots under the button's brain are filled at each level. */
const DOTS: Record<ThinkLevel, number> = { off: 0, low: 1, medium: 2, high: 3 };

/**
 * The filled dots for the status line's `think`, 0 to 3. The count is the level's own, not its place among the levels
 * the model offers, so two dots mean medium whichever model runs, and a plain switch's On fills all three.
 */
export function thinkDots(think: StatusLine['think']): number {
  return DOTS[currentLevel(think)];
}

/** The command that sets the level, sent through `command.invoke` as the model button sends `/model <id>`. */
export function thinkLine(level: ThinkLevel): string {
  return `/think ${level}`;
}

/** The menu button's text: the current item, or just "Thinking" when the current level is not among the rows. */
export function thinkButtonLabel(items: ThinkItem[]): string {
  const current = items.find((item) => item.current);
  return current ? `Thinking: ${current.label}` : 'Thinking';
}

/**
 * The tooltip while a turn runs. The menu is disabled then, as the model button is, though `/think` itself does not
 * wait for an idle conversation: typed during a turn it applies from the next request.
 */
export const THINK_BUSY_TIP = 'Change thinking when Quail is done';
