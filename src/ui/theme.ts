import chalk from 'chalk';
import { applyLightPalette as applyLightStyle, theme } from '../style';
import type { Risk } from '../tools/registry';

/**
 * The UI's styles, built on the shared palette in src/style.ts: risk colours, tool verbs and the spinner. Code outside
 * src/ui imports src/style.ts instead; the palette is re-exported here so UI modules keep one import.
 */
export { look, setAccent, theme } from '../style';

const LIGHT_RISK = { safe: '#4f46e5', network: '#0f766e', write: '#b45309', exec: '#a21caf' };

/** Switch the palette and the risk colours to their light versions (call before setAccent). */
export function applyLightPalette() {
  applyLightStyle();
  Object.assign(riskColor, LIGHT_RISK);
}

export const c = {
  accent: (s: string) => chalk.hex(theme.accent)(s),
  accent2: (s: string) => chalk.hex(theme.accent2)(s),
  muted: (s: string) => chalk.hex(theme.muted)(s),
  faint: (s: string) => chalk.hex(theme.faint)(s),
  text: (s: string) => chalk.hex(theme.text)(s),
};

export const riskColor: Record<Risk, string> = {
  safe: '#a5b4fc',
  network: '#7dd3c0',
  write: '#f5c26b',
  exec: '#f0abfc',
};

export { toolVerb } from '../interaction/approvals';

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/**
 * Whether a screen reader is in use: INK_SCREEN_READER=true, the switch Ink itself reads. quail then drops its
 * decoration (banner art, the egg, spinner and twinkle frames), which a screen reader would read out as noise.
 * Read at call time, so it follows the environment.
 */
export const screenReader = () => process.env.INK_SCREEN_READER === 'true';

/** One frame of the busy spinner; a plain ellipsis for a screen reader. */
export const spinner = (frame: number) => (screenReader() ? '…' : SPINNER[frame % SPINNER.length]);

export const VERBS = [
  'Pecking',
  'Foraging',
  'Scratching around',
  'Fluttering',
  'Preening',
  'Scurrying',
  'Ruffling feathers',
  'Nesting',
  'Hatching ideas',
  'Rustling through the brush',
  'Strutting',
  'Cooing',
];
