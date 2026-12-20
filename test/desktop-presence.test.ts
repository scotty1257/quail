import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { GLYPH_POINTS, glyphPixels, type TrayGlyph } from '../electron/glyphs';
import { doneStep, suspendNote, type TrayCommand, trayMenu, trayState, wakeLockStep } from '../electron/presence';
import { notificationFor } from '../src/interaction/attention';

describe('wakeLockStep', () => {
  it('starts holding the Mac awake when a turn starts running', () => {
    expect(wakeLockStep(false, 1)).toBe('start');
    expect(wakeLockStep(false, 3)).toBe('start');
  });

  it('stops when no turn runs any more', () => {
    expect(wakeLockStep(true, 0)).toBe('stop');
  });

  it('does nothing when it already holds or already lets go', () => {
    expect(wakeLockStep(true, 2)).toBeUndefined();
    expect(wakeLockStep(false, 0)).toBeUndefined();
  });
});

describe('trayState', () => {
  it('needs you while an approval waits, with the waiting count beside the icon', () => {
    expect(trayState({ waiting: 1, running: 2 }, false)).toEqual({
      glyph: 'needs',
      title: '1',
      tooltip: 'Quail: 2 running · 1 waiting',
      status: '2 running · 1 waiting',
    });
  });

  it('needs you even when a reply is also ready', () => {
    expect(trayState({ waiting: 2, running: 0 }, true)).toMatchObject({
      glyph: 'needs',
      title: '2',
      status: '2 waiting',
    });
  });

  it('is busy while a turn runs and nothing waits', () => {
    expect(trayState({ waiting: 0, running: 1 }, false)).toEqual({
      glyph: 'busy',
      title: '',
      tooltip: 'Quail: 1 running',
      status: '1 running',
    });
    expect(trayState({ waiting: 0, running: 1 }, true).glyph).toBe('busy');
  });

  it('shows a reply ready once nothing runs or waits', () => {
    expect(trayState({ waiting: 0, running: 0 }, true)).toEqual({
      glyph: 'done',
      title: '',
      tooltip: 'Quail: a reply is ready',
      status: 'A reply is ready',
    });
  });

  it('is idle otherwise', () => {
    expect(trayState({ waiting: 0, running: 0 }, false)).toEqual({
      glyph: 'idle',
      title: '',
      tooltip: 'Quail: nothing running',
      status: 'Nothing running',
    });
  });
});

describe('trayMenu', () => {
  it('shows the status line, then Show Quail, New Conversation and Quit Quail, each sending its command', () => {
    const send = vi.fn<(c: TrayCommand) => void>();
    const menu = trayMenu(trayState({ waiting: 1, running: 2 }, false), send);
    expect(menu[0]).toMatchObject({ label: '2 running · 1 waiting', enabled: false });
    const items = menu.filter((m): m is MenuItemConstructorOptions & { label: string } => typeof m.label === 'string');
    expect(items.map((m) => m.label)).toEqual([
      '2 running · 1 waiting',
      'Show Quail',
      'New Conversation',
      'Quit Quail',
    ]);
    for (const item of items.slice(1)) (item.click as () => void)();
    expect(send.mock.calls.map((c) => c[0])).toEqual(['show', 'newConversation', 'quit']);
  });
});

describe('doneStep', () => {
  const done = notificationFor({ kind: 'done' }, '/Users/me/project').title;
  const waiting = notificationFor({ kind: 'approval', block: {} }, '/Users/me/project').title;

  it("marks a reply ready when its notification comes while the app isn't focused", () => {
    expect(doneStep(false, { kind: 'notice', title: done, appFocused: false })).toBe(true);
  });

  it('leaves it alone for any other notification, or one while the app is focused', () => {
    expect(doneStep(false, { kind: 'notice', title: waiting, appFocused: false })).toBe(false);
    expect(doneStep(true, { kind: 'notice', title: waiting, appFocused: false })).toBe(true);
    expect(doneStep(false, { kind: 'notice', title: done, appFocused: true })).toBe(false);
  });

  it('clears it when the app is focused', () => {
    expect(doneStep(true, { kind: 'focus' })).toBe(false);
    expect(doneStep(false, { kind: 'focus' })).toBe(false);
  });
});

describe('suspendNote', () => {
  const at = new Date('2026-12-20T09:30:00.000Z');

  it('says nothing when the Mac sleeps with no turn running', () => {
    expect(suspendNote(0, at)).toBeUndefined();
  });

  it('writes a line for engine.log naming how many turns were running', () => {
    expect(suspendNote(1, at)).toBe('--- 2026-12-20T09:30:00.000Z The Mac went to sleep while 1 turn was running.\n');
    expect(suspendNote(2, at)).toBe('--- 2026-12-20T09:30:00.000Z The Mac went to sleep while 2 turns were running.\n');
  });
});

describe('glyphPixels', () => {
  const alpha = (buf: Buffer, size: number, x: number, y: number) => buf[(y * size + x) * 4 + 3];
  const glyphs: TrayGlyph[] = ['idle', 'busy', 'needs', 'done'];

  it('draws 16 points at 1x and 32 pixels at 2x, four bytes a pixel', () => {
    expect(GLYPH_POINTS).toBe(16);
    for (const glyph of glyphs) {
      expect(glyphPixels(glyph, 16)).toHaveLength(16 * 16 * 4);
      expect(glyphPixels(glyph, 32)).toHaveLength(32 * 32 * 4);
    }
  });

  it('is black in every colour channel, so macOS can tint it as a template image', () => {
    for (const glyph of glyphs) {
      const buf = glyphPixels(glyph, 32);
      for (let i = 0; i < buf.length; i += 4) expect([buf[i], buf[i + 1], buf[i + 2]]).toEqual([0, 0, 0]);
    }
  });

  it('fills the ring and leaves the corners and the edges clear, in every state', () => {
    for (const glyph of glyphs) {
      const one = glyphPixels(glyph, 16);
      // On the ring, left of centre: it spans 5 to 6.5 points from the middle.
      expect(alpha(one, 16, 2, 7), glyph).toBe(255);
      expect(alpha(one, 16, 0, 0), glyph).toBe(0);
      expect(alpha(one, 16, 0, 7), glyph).toBe(0);
      expect(alpha(one, 16, 15, 15), glyph).toBe(0);
      const two = glyphPixels(glyph, 32);
      expect(alpha(two, 32, 4, 15), glyph).toBe(255);
      expect(alpha(two, 32, 0, 15), glyph).toBe(0);
    }
  });

  it('is clear inside the ring when idle, filled when needed, filled below the middle when busy, dotted when done', () => {
    const idle = glyphPixels('idle', 16);
    const needs = glyphPixels('needs', 16);
    const busy = glyphPixels('busy', 16);
    const done = glyphPixels('done', 16);
    expect(alpha(idle, 16, 7, 7)).toBe(0);
    expect(alpha(needs, 16, 7, 7)).toBe(255);
    expect(alpha(needs, 16, 7, 4)).toBe(255);
    expect(alpha(busy, 16, 7, 10)).toBe(255);
    expect(alpha(busy, 16, 7, 5)).toBe(0);
    expect(alpha(done, 16, 7, 7)).toBe(255);
    expect(alpha(done, 16, 7, 4)).toBe(0);
  });

  it('is anti-aliased: an edge pixel is partly covered', () => {
    const buf = glyphPixels('needs', 32);
    const alphas = new Set<number>();
    for (let i = 3; i < buf.length; i += 4) alphas.add(buf[i]);
    expect([...alphas].some((a) => a > 0 && a < 255)).toBe(true);
  });
});
