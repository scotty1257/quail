import type { ConnectionState } from '../connection';

/** What the terminal's viewer window shows: a notice saying why there is nothing and what to do, or its panes. */
export type WindowView =
  | { kind: 'notice'; title: string; text: string }
  | { kind: 'panes'; viewer: boolean; mockups: boolean };

/**
 * What the terminal's viewer window (web/src/viewer-page.tsx) shows, given its connection and whether a part is open
 * and the conversation has sets of mockups: the 3D viewer, the mockups, or both, stacked; otherwise a notice. A
 * window the terminal gave to a newer one (or that outlived the terminal) says so even while it still holds panes.
 */
export function windowView(state: ConnectionState, has: { part: boolean; sets: boolean }): WindowView {
  if (state === 'signedOut')
    return {
      kind: 'notice',
      title: 'This viewer window has closed',
      text: 'Type /view3d or /mockup in the terminal to open the window again.',
    };
  if (has.part || has.sets) return { kind: 'panes', viewer: has.part, mockups: has.sets };
  if (state === 'ready')
    return {
      kind: 'notice',
      title: 'Nothing to show yet',
      text: 'Type /view3d <path> or ask for a mockup in the terminal.',
    };
  return {
    kind: 'notice',
    title: 'Connecting to quail',
    text: 'If this stays, type /view3d or /mockup in the terminal.',
  };
}
