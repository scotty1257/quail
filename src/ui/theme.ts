import chalk from 'chalk';
import type { Risk } from '../tools/registry';

/** Twilight purple: lavender and orchid accents on violet-tinted greys. */
export const theme = {
  accent: '#b794f6',
  accent2: '#e879f9',
  cream: '#ede7ff',
  text: '#e4dff0',
  muted: '#9088a8',
  faint: '#615a78',
  border: '#4c4366',
  user: '#c4b5fd',
  code: '#f0abfc',
  link: '#a5b4fc',
  ok: '#8bd5a8',
  warn: '#f5c26b',
  err: '#fb7185',
  think: '#9f8fe0',
};

/** The same palette for light backgrounds: dark text and deeper accents so nothing washes out. */
const LIGHT = {
  accent: '#7c3aed',
  accent2: '#c026d3',
  cream: '#2d2440',
  text: '#2a2438',
  muted: '#5f5878',
  faint: '#8a83a0',
  border: '#c9c0dc',
  user: '#6d28d9',
  code: '#a21caf',
  link: '#4f46e5',
  ok: '#15803d',
  warn: '#b45309',
  err: '#be123c',
  think: '#6d5bd0',
};
const LIGHT_RISK = { safe: '#4f46e5', network: '#0f766e', write: '#b45309', exec: '#a21caf' };

/** Switch to the light palette (call before setAccent so configured accents still win). */
export function applyLightPalette() {
  Object.assign(theme, LIGHT);
  Object.assign(riskColor, LIGHT_RISK);
}

export function setAccent(accent?: string, accent2?: string) {
  if (accent) theme.accent = accent;
  if (accent2) theme.accent2 = accent2;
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
