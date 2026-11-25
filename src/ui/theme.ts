import chalk from 'chalk';
import type { Risk } from '../tools/registry';

/** A warm, earthy palette — quail feathers: sand, rust, cream and slate. */
export const theme = {
  accent: '#f4a261',
  accent2: '#e76f51',
  cream: '#f1e3c8',
  text: '#e8e2d6',
  muted: '#8b8478',
  faint: '#5c574f',
  border: '#4a453e',
  user: '#9ec5d8',
  code: '#e9c46a',
  link: '#7fb8d4',
  ok: '#8fbf7f',
  warn: '#e9c46a',
  err: '#e76f51',
  think: '#a59cc4',
};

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
  safe: '#7fb8d4',
  network: '#88c0b0',
  write: '#e9c46a',
  exec: '#d08bb0',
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
