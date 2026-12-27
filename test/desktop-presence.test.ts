import type { MenuItemConstructorOptions } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { oncePerTurn, onlyChanges } from '../electron/changes';
import { GLYPH_POINTS, glyphPixels, type TrayGlyph } from '../electron/glyphs';
import { NO_CONVERSATIONS } from '../electron/messages';
import {
  doneStep,
  menuStatus,
  suspendNote,
  type TrayCommand,
  trayMenu,
  trayState,
  wakeLockStep,
} from '../electron/presence';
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

const chat = (sessionId: string, title: string | null = sessionId, cwd = '/Users/me') => ({ sessionId, title, cwd });

describe('trayMenu', () => {
  const send = vi.fn<(c: TrayCommand) => void>();
  beforeEach(() => send.mockReset());
  const quiet = trayState({ waiting: 0, running: 0 }, false).status;
  const menuOf = (lists: Partial<typeof NO_CONVERSATIONS>, status = quiet) =>
    trayMenu({ status, conversations: { ...NO_CONVERSATIONS, ...lists } }, '/Users/me', send);
  const drawn = (menu: MenuItemConstructorOptions[]) =>
    menu.map((m) => (m.type === 'header' ? `# ${m.label}` : (m.label ?? '-')));
  const labelOf = (title: string | null, cwd?: string) => menuOf({ unseen: [chat('a', title, cwd)] })[3].label;

  it('lists the conversations that wait, run and have a new reply, under the status line', () => {
    const menu = menuOf(
      {
        waiting: [chat('w', 'Fix the login', '/Users/me/src/quail')],
        running: [chat('r', 'Plan the trip')],
        unseen: [chat('u1', 'Read this'), chat('u2', 'And this')],
      },
      '2 running · 1 waiting',
    );
    expect(drawn(menu)).toEqual([
      '2 running · 1 waiting',
      '-',
      '# Waiting for you',
      'Fix the login · quail',
      '-',
      '# Running',
      'Plan the trip',
      '-',
      '# New reply',
      'Read this',
      'And this',
      '-',
      'Show Quail',
      'New Conversation',
      '-',
      'Quit Quail',
    ]);
    for (const at of [3, 6, 10]) (menu[at].click as () => void)();
    expect(send.mock.calls.map((c) => c[0])).toEqual(
      ['w', 'r', 'u2'].map((sessionId) => ({ kind: 'openConversation', sessionId })),
    );
  });

  it('lists five and says how many more there are, which shows Quail', () => {
    const seven = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id) => chat(id));
    const menu = menuOf({ unseen: seven });
    expect(drawn(menu).slice(2, 9)).toEqual(['# New reply', 'a', 'b', 'c', 'd', 'e', '2 more…']);
    (menu[8].click as () => void)();
    expect(send.mock.calls).toEqual([['show']]);
    expect(drawn(menuOf({ unseen: seven.slice(0, 5) }))).not.toContain('0 more…');
  });

  it('names one by its title and its folder, which home is not', () => {
    expect(labelOf('Fix it', '/Users/me/src/quail')).toBe('Fix it · quail');
    for (const cwd of ['/Users/me', '/Users/me/', '/', '']) expect(labelOf('Fix it', cwd), cwd).toBe('Fix it');
    for (const title of [null, '', ' \n ']) expect(labelOf(title)).toBe('Untitled conversation');
  });

  it('keeps a name on one line, as text, and short enough for a menu', () => {
    expect(labelOf('Salt & pepper', '/w/R&D')).toBe('Salt && pepper · R&&D');
    expect(labelOf('First\nSecond\tthird')).toBe('First Second third');
    expect(labelOf('exe.\u202Egpj', '/w/a\nb')).toBe('exe.\\u202egpj · a\\nb');
    const long = labelOf('A question that goes on '.repeat(5), `/w/${'folder'.repeat(10)}`) ?? '';
    expect(long).toMatch(/^A question that goes on [\w ]+… · folder\w+…$/);
    expect(long.length).toBeLessThan(75);
  });

  it('shows the status line, then Show Quail, New Conversation and Quit Quail, each sending its command', () => {
    const menu = menuOf({}, trayState({ waiting: 1, running: 2 }, false).status);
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

describe('menuStatus', () => {
  const lists = (waiting: number, running: number, unseen = 0) => {
    const chats = (n: number) => Array.from({ length: n }, (_, i) => chat(`c${i}`));
    return { waiting: chats(waiting), running: chats(running), unseen: chats(unseen) };
  };

  it('counts what the menu lists below it, whatever the counts of turns say', () => {
    // One turn that waits for an approval both runs and waits: it is one row, under Waiting for you.
    expect(menuStatus('1 running · 1 waiting', lists(1, 0))).toBe('1 waiting');
    // A /compact holds a conversation and is no turn.
    expect(menuStatus('1 running', lists(0, 2))).toBe('2 running');
    expect(menuStatus('Nothing running', lists(0, 1))).toBe('1 running');
    expect(menuStatus('A reply is ready', lists(2, 1, 1))).toBe('1 running · 2 waiting');
  });

  it('says what the icon does when nothing waits or runs in the lists', () => {
    expect(menuStatus('Nothing running', lists(0, 0, 3))).toBe('Nothing running');
    expect(menuStatus('A reply is ready', lists(0, 0, 1))).toBe('A reply is ready');
    // The icon's counts come a moment before the lists.
    expect(menuStatus('1 running', lists(0, 0))).toBe('1 running');
  });
});

describe('onlyChanges', () => {
  it('passes a value on only when it differs from the last, so an open menu is not replaced by its twin', () => {
    const applied: unknown[] = [];
    const show = onlyChanges((value: { a: number[] }) => applied.push(value));
    show({ a: [1] });
    show({ a: [1] });
    show({ a: [1, 2] });
    show({ a: [1] });
    expect(applied).toEqual([{ a: [1] }, { a: [1, 2] }, { a: [1] }]);
  });
});

describe('oncePerTurn', () => {
  const turn = () => new Promise((r) => setImmediate(r));

  it('acts once a turn of the event loop, after everything in it, and not once cancelled', async () => {
    let value = 0;
    const seen: number[] = [];
    const tell = oncePerTurn(() => seen.push(value));
    for (value = 1; value < 3; value++) tell.ask();
    expect(seen).toEqual([]);
    await turn();
    expect(seen).toEqual([3]);
    tell.ask();
    await turn();
    expect(seen).toEqual([3, 3]);
    tell.ask();
    tell.cancel();
    await turn();
    expect(seen).toEqual([3, 3]);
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
