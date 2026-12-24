import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withoutReversal } from './util/text';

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

/** Whether OSC 8 links are drawn: what `ui.links` and the terminal decided (see setLinks). */
export const linksEnabled = () => enabled;

/** `text` as a clickable link to a local file (plain text when links are off). */
export function fileLink(path: string, text: string, cwd = process.cwd()): string {
  if (!enabled || !path) return text;
  const abs = isAbsolute(path) ? path : resolve(cwd, path);
  return `\x1b]8;;${pathToFileURL(abs).href}\x07${text}\x1b]8;;\x07`;
}

/**
 * An http or https address with no control character in it, nor a mark that turns its reading direction round: the
 * only kind that goes inside a link's escape, or is written out.
 */
function plainWebAddress(url: string): boolean {
  if (/[\x00-\x1f\x7f-\x9f]/.test(url) || withoutReversal(url) !== url) return false;
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/**
 * `text` as a clickable link to a web address. With links off the address is written out after the words, so it can
 * still be copied or opened by a terminal that finds addresses itself. An address that is not plain http or https
 * is never written into the escape or after the words: the text comes back alone.
 */
export function webLink(url: string, text: string): string {
  if (!plainWebAddress(url)) return text;
  return enabled ? `\x1b]8;;${url}\x07${text}\x1b]8;;\x07` : `${text} ${url}`;
}

/**
 * `text` as a clickable link to a web address when links are on, and the text alone otherwise: for a mark whose
 * address is not worth writing out (a citation's number), where webLink would add it after the words.
 */
export function quietWebLink(url: string, text: string): string {
  return enabled && plainWebAddress(url) ? `\x1b]8;;${url}\x07${text}\x1b]8;;\x07` : text;
}
