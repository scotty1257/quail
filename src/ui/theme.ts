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

export const toolVerb: Record<string, string> = {
  read_file: 'Read',
  list_dir: 'List',
  grep: 'Search',
  edit_file: 'Edit',
  write_file: 'Write',
  run_command: 'Run',
  web_search: 'Web search',
  fetch_url: 'Fetch',
  memory: 'Memory',
  notes: 'Notes',
  todos: 'Todos',
  now: 'Clock',
  plan: 'Plan',
  exit_plan: 'Plan',
  task: 'Agent',
  jobs: 'Jobs',
  check: 'Check',
  calculate: 'Calculate',
  location: 'Locate',
  places: 'Places',
  route: 'Route',
  weather: 'Weather',
};

export const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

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
