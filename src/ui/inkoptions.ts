import type { RenderOptions } from 'ink';

/**
 * How quail mounts Ink. `incrementalRendering` rewrites only the rows that changed: without it every frame (each
 * streamed token, each spinner tick) erases and repaints the whole screen, which flickers and jitters on terminals
 * that don't support synchronized updates. Measured on a streamed reply in a 100×40 fullscreen: 2.6× fewer bytes,
 * no row erased, and the same final screen in a terminal emulator.
 */
export function inkOptions(fullscreen: boolean): RenderOptions {
  return {
    exitOnCtrlC: false,
    alternateScreen: fullscreen,
    incrementalRendering: true,
    kittyKeyboard: { mode: 'auto', flags: ['disambiguateEscapeCodes'] },
  };
}
