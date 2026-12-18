import { describe, expect, it } from 'vitest';
import { windowView } from '../web/src/viewer/window';

describe("the terminal viewer window's choice of what to show", () => {
  it('shows the 3D viewer, the mockups, or both, whatever the connection is doing', () => {
    expect(windowView('ready', { part: true, sets: false })).toEqual({ kind: 'panes', viewer: true, mockups: false });
    expect(windowView('ready', { part: false, sets: true })).toEqual({ kind: 'panes', viewer: false, mockups: true });
    expect(windowView('offline', { part: true, sets: true })).toEqual({ kind: 'panes', viewer: true, mockups: true });
  });

  it('says there is nothing yet once connected, and that it is connecting before', () => {
    expect(windowView('ready', { part: false, sets: false })).toEqual({
      kind: 'notice',
      title: 'Nothing to show yet',
      text: 'Type /view3d <path> or ask for a mockup in the terminal.',
    });
    expect(windowView('connecting', { part: false, sets: false })).toMatchObject({ title: 'Connecting to quail' });
  });

  it('says the window has closed when the terminal gave it away, even with panes to show', () => {
    expect(windowView('signedOut', { part: true, sets: true })).toEqual({
      kind: 'notice',
      title: 'This viewer window has closed',
      text: 'Type /view3d or /mockup in the terminal to open the window again.',
    });
  });
});
