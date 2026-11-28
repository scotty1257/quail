import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Terminals known to open OSC 8 hyperlinks (others may print them oddly, so they're off there by default). */
export function terminalSupportsLinks(env: NodeJS.ProcessEnv = process.env): boolean {
  const prog = env.TERM_PROGRAM ?? '';
  if (['iTerm.app', 'WezTerm', 'ghostty', 'vscode', 'Hyper', 'Tabby', 'rio'].includes(prog)) return true;
  if (env.KITTY_WINDOW_ID || env.WT_SESSION || env.KONSOLE_VERSION) return true;
  if (Number(env.VTE_VERSION ?? 0) >= 5000) return true;
  return /kitty|ghostty|wezterm|foot/.test(env.TERM ?? '');
}

let enabled = false;
/** "auto" follows terminalSupportsLinks; "on" / "off" force it. */
export function setLinks(mode: 'auto' | 'on' | 'off', env: NodeJS.ProcessEnv = process.env) {
  enabled = mode === 'on' || (mode === 'auto' && terminalSupportsLinks(env));
}

/** `text` as a clickable link to a local file (plain text when links are off). */
export function fileLink(path: string, text: string, cwd = process.cwd()): string {
  if (!enabled || !path) return text;
  const abs = isAbsolute(path) ? path : resolve(cwd, path);
  return `\x1b]8;;${pathToFileURL(abs).href}\x07${text}\x1b]8;;\x07`;
}
