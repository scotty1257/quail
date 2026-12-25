import type { RenderOptions } from 'ink';

/**
 * How quail mounts Ink. `incrementalRendering` rewrites only the rows that changed: without it every frame (each
 * streamed token, each spinner tick) erases and repaints the whole screen, which flickers and jitters on terminals
 * that don't support synchronized updates. Measured on a streamed reply in a 100×40 fullscreen: 2.6× fewer bytes,
 * no row erased, and the same final screen in a terminal emulator.
 *
 * `keyReports`: the terminal knows the kitty keyboard protocol (startKeyReports). Ink asks it for Escape and keys with
 * Ctrl or Alt as escape codes, and takes that back while another program has the terminal and as it ends; the shutdown
 * (src/shutdown.ts) does when Ink can't. An open box asks for more on top (keyreports.ts), which goes with it.
 */
export function inkOptions(fullscreen: boolean, keyReports: boolean): RenderOptions {
  return {
    exitOnCtrlC: false,
    alternateScreen: fullscreen,
    incrementalRendering: true,
    kittyKeyboard: kittyKeyboard(keyReports),
  };
}

/** What Ink asks of the keyboard, in the start-up question about trust too. */
export const kittyKeyboard = (keyReports: boolean): RenderOptions['kittyKeyboard'] => ({
  mode: keyReports ? 'enabled' : 'disabled',
  flags: ['disambiguateEscapeCodes'],
});
