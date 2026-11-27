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
  /** The twilight gradient runs sky → accent → accent2 → rose → peach (see gradient.ts). */
  sky: '#7dd3fc',
  rose: '#f472b6',
  peach: '#fdba74',
  /** Text on an accent-coloured pill. */
  onAccent: '#1a1426',
  /** The header card's diagonal gradient, top left to bottom right. */
  card1: '#231d3d',
  card2: '#2c2347',
  card3: '#3a2451',
  /** Filled panels in place of borders: messages and the input (panel), code and tool output (panel2), the status bar. */
  panel: '#2e2645',
  panel2: '#211b31',
  bar: '#262038',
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
  sky: '#0284c7',
  rose: '#db2777',
  peach: '#ea580c',
  onAccent: '#ffffff',
  card1: '#e0e7ff',
  card2: '#ede9fe',
  card3: '#fce7f3',
  panel: '#ece7f8',
  panel2: '#f5f2fb',
  bar: '#e6e1f7',
  user: '#6d28d9',
  code: '#a21caf',
  link: '#4f46e5',
  ok: '#15803d',
  warn: '#b45309',
  err: '#be123c',
  think: '#6d5bd0',
};
const LIGHT_RISK = { safe: '#4f46e5', network: '#0f766e', write: '#b45309', exec: '#a21caf' };

/** Which palette is in use: art drawn in fixed colours (the header quail) picks its light or dark version. */
export const look = { light: false };

/** Switch to the light palette (call before setAccent so configured accents still win). */
export function applyLightPalette() {
  look.light = true;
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
