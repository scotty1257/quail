import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Engine, NOTICED_MS, noticeSaid, startEngine } from '../electron/engine-core';
import { type EngineChild, EngineSupervisor, REACTIONS_KEPT } from '../electron/engineproc';
import { GLYPH_POINTS, glyphPixels } from '../electron/glyphs';
import {
  asEngineToMain,
  asMainToEngine,
  type EngineToMain,
  type MainToEngine,
  NO_CONVERSATIONS,
} from '../electron/messages';
import {
  assistantItem,
  assistantNotification,
  noticePressed,
  OwnerWhereabouts,
  STOP_FAILED,
  type TrayCommand,
  trayMenu,
  trayState,
} from '../electron/presence';
import type { Desk, Told } from '../src/autonomy/desk';
import { type Config, DEFAULTS } from '../src/config';
import type { AssistantView } from '../src/interaction/assistant';
import type { AssistantNotice, Keeper, KeeperParts, Presence } from '../src/keeper/types';
import { closeDb } from '../src/store/db';
import { openNotices } from '../src/store/nudges';
import { appBundleOf, OPEN_LABEL, openAgentPath, setOpenAtLogin } from '../src/util/openatlogin';
import { realTempDir } from './helpers';

/**
 * The assistant in the desktop app: its notifications (docs/superpowers/specs/2026-12-27-assistant/01-core.md, 16.7),
 * Pause and Stop in the menu bar, the glyph while something records, where the owner is, and opening at login. A
 * notification can stop something; none allows anything; by default none names anything private. When and whether one
 * goes up at all is the gate's (test/initiative-notices.test.ts).
 */

/** A time of day on this Mac's clock, since the quiet hours go by that. */
const at = (hour: number, minute = 0) => new Date(2026, 11, 28, hour, minute).getTime();
const NOON = at(12);
const HERE: Presence = { state: 'typing', since: NOON };
const TITLE = 'Send a mail to Ana';

const settings = (o: Partial<Config['assistant']> = {}): Config => ({
  ...structuredClone(DEFAULTS),
  assistant: { ...DEFAULTS.assistant, on: true, ...o },
});

const WAITING: AssistantNotice = { what: 'waiting', count: 1, title: TITLE };
const HELD: AssistantNotice = { what: 'held', effect: 4, due: at(12, 10), title: TITLE };
const AGAIN: AssistantNotice = { ...HELD, due: at(8, 14), again: true };
const SCREEN: AssistantNotice = { what: 'held', effect: 5, due: at(16, 10), title: 'Fill in the form', screen: true };
const UNKNOWN: AssistantNotice = { what: 'unknown', effect: 4, title: TITLE };
const FAILED: AssistantNotice = { what: 'failed', effect: 4, title: TITLE };
const SOURCE: AssistantNotice = { what: 'source', source: 'calendar' };
const NUDGE: AssistantNotice = {
  what: 'nudge',
  nudge: 31,
  kind: 'reply',
  title: 'Ana asks if Thursday at two works',
  text: 'You are free then. A yes is ready to send.',
};

/** What the main process shows of a notice the gate let through: `title / body [buttons]`, and `(silent)`. */
function shown(
  n: AssistantNotice,
  config = settings(),
  o: { way?: 'sound' | 'silent'; presence?: Presence } = {},
): string | undefined {
  const said = noticeSaid(n, { way: o.way ?? 'sound', row: 7 }, config, o.presence ?? HERE);
  if (!said) return undefined;
  // It crosses the process boundary, and is read there field by field.
  const read = asEngineToMain(structuredClone({ type: 'notice', ...said }));
  if (read?.type !== 'notice') throw new Error('the main process dropped the notice');
  const { title, body, buttons, silent } = assistantNotification(read);
  return `${title} / ${body} [${buttons.join(', ')}]${silent ? ' (silent)' : ''}`;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOON });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('a notification of the assistant (core 16.7)', () => {
  it.each<[string, AssistantNotice, string]>([
    ['something waits', WAITING, 'Quail is waiting for you / An action needs your answer. [Open]'],
    ['something is held', HELD, 'Quail is about to send something / It goes out at 12:10. [Stop, Open]'],
    [
      'its hold started again',
      AGAIN,
      'Quail is about to send something / It was held while you were away. It goes out at 08:14. [Stop, Open]',
    ],
    ['it takes the screen', SCREEN, 'Quail is about to use your screen / It starts at 16:10. [Stop, Open]'],
    [
      'nobody can say whether it went',
      UNKNOWN,
      "Quail isn't sure something was sent / Look at it on the Assistant page. [Open]",
    ],
    [
      'a source stopped',
      SOURCE,
      "Quail can't read your calendar any more / Open the Assistant page to see why. [Open]",
    ],
  ])('when %s, says so and offers only what can stop it', (_, notice, words) => {
    expect(shown(notice)).toBe(words);
  });

  it('offers Later and Not this kind on what quail says by itself, and a click opens Quail', () => {
    expect(shown(NUDGE)).toBe(
      'Quail has something for you / Open the Assistant page to see it. [Later, Not this kind]',
    );
    expect(shown(NUDGE, settings({ noticeDetails: true }), { way: 'silent' })).toBe(
      'Ana asks if Thursday at two works / You are free then. A yes is ready to send. [Later, Not this kind] (silent)',
    );
    const said = assistantNotification({ notice: NUDGE, details: false, way: 'silent', row: 7 });
    // The one that comes back after Later takes the place of the first.
    expect(said).toMatchObject({ nudge: 31, id: 'nudge-31', row: 7 });
  });

  it('puts a newer word on what the owner was just told up in the place of that notification', () => {
    const said = noticeSaid({ ...NUDGE, replaces: 30 }, { way: 'silent', row: 8 }, settings(), HERE);
    const read = asEngineToMain(structuredClone({ type: 'notice', ...said }));
    if (read?.type !== 'notice') throw new Error('the main process dropped the notice');
    expect(read.notice).toMatchObject({ nudge: 31, replaces: 30 });
    expect(assistantNotification(read)).toMatchObject({ nudge: 31, id: 'nudge-30', silent: true, row: 8 });
    const odd = asEngineToMain({ type: 'notice', notice: { ...NUDGE, replaces: 'x' }, way: 'silent', row: 8 });
    expect(odd?.type === 'notice' && odd.notice).not.toHaveProperty('replaces');
  });

  it('offers only Open on several things at once, since a press would not say which it was about', () => {
    expect(shown({ ...NUDGE, more: 2 })).toBe(
      'Quail has 3 things for you / Open the Assistant page to see them. [Open]',
    );
    const said = assistantNotification({ notice: { ...NUDGE, more: 2 }, details: false, way: 'silent', row: 7 });
    expect(said.nudge).toBeUndefined();
    expect(said.id).toBeUndefined();
  });

  it('names nothing with the details off, as they are by default, and no title leaves the engine', () => {
    expect(DEFAULTS.assistant.noticeDetails).toBe(false);
    const said = (n: AssistantNotice) => noticeSaid(n, { way: 'sound', row: 7 }, settings(), HERE);
    for (const n of [WAITING, HELD, UNKNOWN, FAILED, SCREEN]) {
      expect(said(n)?.details).toBe(false);
      expect(JSON.stringify(said(n))).not.toContain('Send a mail');
      expect(JSON.stringify(said(n))).not.toContain('form');
    }
    const nudge = { what: 'nudge', nudge: 1, kind: 'reply', title: 'Ana asks', text: 'Lunch?' } as const;
    expect(JSON.stringify(said(nudge))).not.toMatch(/Ana|Lunch/);
  });

  it("says the card's title with assistant.noticeDetails on, but not on a locked screen", () => {
    const details = settings({ noticeDetails: true });
    expect(shown(WAITING, details)).toBe(`Quail is waiting for you / ${TITLE}. It needs your answer. [Open]`);
    expect(shown(HELD, details)).toBe('Quail is about to send a mail to Ana / It goes out at 12:10. [Stop, Open]');
    const locked: Presence = { state: 'locked', since: NOON };
    expect(shown(HELD, details, { presence: locked })).toBe(
      'Quail is about to send something / It goes out at 12:10. [Stop, Open]',
    );
    expect(JSON.stringify(noticeSaid(HELD, { way: 'sound', row: 7 }, details, locked))).not.toContain(TITLE);
  });

  it('has no sound when the gate said it goes without, and names the row it is about', () => {
    expect(shown(HELD, settings(), { way: 'silent' })).toBe(
      'Quail is about to send something / It goes out at 12:10. [Stop, Open] (silent)',
    );
    expect(noticeSaid(WAITING, { way: 'silent', row: 7 }, settings(), HERE)).toMatchObject({ way: 'silent', row: 7 });
  });

  it('shows nothing while the assistant is off', () => {
    for (const n of [WAITING, HELD, UNKNOWN, FAILED, SOURCE])
      expect(noticeSaid(n, { way: 'sound', row: 7 }, settings({ on: false }), HERE)).toBeUndefined();
  });
});

describe('a press on a notification', () => {
  const held = assistantNotification({ notice: HELD, details: false, way: 'sound', row: 7 });
  const waiting = assistantNotification({ notice: WAITING, details: false, way: 'sound', row: 8 });

  it('takes back the act it is about with Stop, and that is all it can ask for', () => {
    expect(noticePressed(held, 0)).toEqual({ tell: { type: 'assistant', do: 'takeBack', id: 4 } });
  });

  it('only opens Quail with Open, or a click on it', () => {
    expect(noticePressed(held, 1)).toBe('open');
    expect(noticePressed(held, 'click')).toBe('open');
    expect(noticePressed(waiting, 0)).toBe('open');
    expect(noticePressed(waiting, 'click')).toBe('open');
  });

  it('has Later and Not this kind ask to be quieter about the one nudge it names, and nothing else', () => {
    const nudge = assistantNotification({ notice: NUDGE, details: false, way: 'silent', row: 9 });
    expect(noticePressed(nudge, 0)).toEqual({ tell: { type: 'assistant', do: 'react', id: 31, reaction: 'later' } });
    expect(noticePressed(nudge, 1)).toEqual({ tell: { type: 'assistant', do: 'react', id: 31, reaction: 'quiet' } });
    expect(noticePressed(nudge, 'click')).toBe('open');
    expect(noticePressed(nudge, 2)).toBeUndefined();
    expect(noticePressed({ ...nudge, nudge: undefined }, 0)).toBeUndefined();
    for (const pressed of [noticePressed(nudge, 0), noticePressed(nudge, 1)])
      if (pressed && pressed !== 'open') expect(asMainToEngine(pressed.tell)).toEqual(pressed.tell);
  });

  it('does nothing for a button it does not have', () => {
    expect(noticePressed(held, 2)).toBeUndefined();
    expect(noticePressed(waiting, 1)).toBeUndefined();
    expect(noticePressed({ ...held, stop: undefined }, 0)).toBeUndefined();
  });
});

describe('a Stop that could not stop it', () => {
  it('is said in a notification of its own that names nothing and only opens Quail', () => {
    expect(STOP_FAILED).toEqual({
      title: "Quail couldn't stop it",
      body: 'It may have gone out already. Look at it on the Assistant page.',
      silent: false,
      buttons: ['Open'],
    });
    expect(noticePressed(STOP_FAILED, 0)).toBe('open');
    expect(asEngineToMain({ type: 'stopFailed', effect: 4 })).toEqual({ type: 'stopFailed' });
  });

  it('is known in the main process when no engine was there to hear it', () => {
    const said: unknown[] = [];
    let hear: (data: unknown) => void = () => {};
    const child: EngineChild<never> = {
      postMessage: (msg) => void said.push(msg),
      onMessage: (fn) => (hear = fn),
      onExit: () => {},
      onStderr: () => {},
      kill: () => {},
    };
    const supervisor = new EngineSupervisor<never>({ fork: () => child });
    const stop = { type: 'assistant', do: 'takeBack', id: 4 } as const;
    expect(supervisor.tell(stop)).toBe(false);
    supervisor.start();
    expect(supervisor.tell(stop)).toBe(false);
    hear({ type: 'ready', version: '1', notify: { on: true, afterSeconds: 20 } });
    expect(supervisor.tell(stop)).toBe(true);
    expect(said).toEqual([stop]);
  });
});

describe('a press of Later or Not this kind while the engine starts', () => {
  function supervisor() {
    const said: unknown[] = [];
    let hear: (data: unknown) => void = () => {};
    const child: EngineChild<never> = {
      postMessage: (msg) => void said.push(msg),
      onMessage: (fn) => (hear = fn),
      onExit: () => {},
      onStderr: () => {},
      kill: () => {},
    };
    const s = new EngineSupervisor<never>({ fork: () => child });
    const ready = () => hear({ type: 'ready', version: '1', notify: { on: true, afterSeconds: 20 } });
    return { s, said, ready };
  }
  const later = (id: number) => ({ type: 'assistant', do: 'react', id, reaction: 'later' }) as const;

  it('waits for the engine to be ready, up to 20 of them, and nothing else does', () => {
    const { s, said, ready } = supervisor();
    expect(s.tell(later(1))).toBe(true);
    s.start();
    for (let id = 2; id <= REACTIONS_KEPT; id++) expect(s.tell(later(id))).toBe(true);
    expect(s.tell(later(99))).toBe(false);
    // A Stop is never taken for heard, and where the owner is is read anew once the engine is ready.
    expect(s.tell({ type: 'assistant', do: 'takeBack', id: 4 })).toBe(false);
    expect(s.tell({ type: 'presence', state: 'typing', since: 1 })).toBe(false);
    expect(said).toEqual([]);
    ready();
    expect(said).toEqual(Array.from({ length: REACTIONS_KEPT }, (_, i) => later(i + 1)));
    expect(s.tell(later(5))).toBe(true);
    expect(said).toHaveLength(REACTIONS_KEPT + 1);
  });

  it('is dropped once the app quits', async () => {
    const { s, said } = supervisor();
    void s.shutdown();
    expect(s.tell(later(1))).toBe(false);
    expect(said).toEqual([]);
  });
});

describe('where the owner is, as the main process tells the engine', () => {
  const active = (seconds = 0) => ({ state: 'active', seconds }) as const;

  it('is told when it changed, and not at all while the assistant is off', () => {
    const where = new OwnerWhereabouts();
    expect(where.look(false, active(), 1)).toBeUndefined();
    expect(where.look(true, active(), 1)).toEqual({ state: 'typing', since: 1, back: 1 });
    expect(where.look(true, active(2), 3)).toBeUndefined();
    expect(where.look(true, active(20), 4)).toEqual({ state: 'pause', since: 4, back: 1 });
  });

  it('takes the first reading at the Mac for the owner coming back, so a hold that came due meanwhile starts again', () => {
    expect(new OwnerWhereabouts().look(true, active(), 7)).toEqual({ state: 'typing', since: 7, back: 7 });
    expect(new OwnerWhereabouts().look(true, active(20), 7)).toEqual({ state: 'pause', since: 7, back: 7 });
    // Not known to be here: nothing new to the engine, which takes them for locked already.
    expect(new OwnerWhereabouts().look(true, { state: 'locked', seconds: 0 }, 7)).toBeUndefined();
  });

  it('is locked when macOS can say neither, or says what is no number', () => {
    for (const reading of [
      { state: 'unknown', seconds: 0 },
      { state: 'locked', seconds: 0 },
      { state: 'active', seconds: Number.NaN },
    ] as const)
      expect(new OwnerWhereabouts().look(true, reading, 1), JSON.stringify(reading)).toBeUndefined();
    const where = new OwnerWhereabouts();
    where.look(true, active(), 1);
    for (const reading of [
      { state: 'unknown', seconds: 0 },
      { state: 'active', seconds: Number.NaN },
    ] as const) {
      expect(where.look(true, reading, 2)?.state, JSON.stringify(reading)).toBe('locked');
      where.look(true, active(), 3);
    }
  });

  it('is locked at once when the screen locks or the Mac goes to sleep, before the next look', () => {
    const where = new OwnerWhereabouts();
    where.look(true, active(), 1);
    expect(where.locked(true, 2)).toEqual({ state: 'locked', since: 2, back: 1 });
    expect(where.locked(true, 3)).toBeUndefined();
    // Back at the Mac: they came back, so a hold that ran out meanwhile starts again.
    expect(where.look(true, active(), 4)).toEqual({ state: 'typing', since: 4, back: 4 });
    expect(new OwnerWhereabouts().locked(false, 5)).toBeUndefined();
  });

  it('tells a new engine a fresh reading, never what an earlier one was told', () => {
    const where = new OwnerWhereabouts();
    where.look(true, active(), 1);
    where.forget(2);
    // The same reading is told again, to the engine that knows nothing yet, as somebody who came back.
    expect(where.look(true, active(), 2)).toEqual({ state: 'typing', since: 2, back: 2 });
  });

  it('forgets what it told while the assistant is off, so a reading after it is told whole', () => {
    const where = new OwnerWhereabouts();
    where.look(true, active(), 1);
    where.look(false, active(), 2);
    expect(where.look(true, active(), 3)).toEqual({ state: 'typing', since: 3, back: 3 });
  });
});

describe('the messages of the assistant between the main process and the engine', () => {
  it('reads what the menu bar and a notification ask for, and nothing that allows', () => {
    for (const msg of [
      { type: 'assistant', do: 'pause' },
      { type: 'assistant', do: 'resume' },
      { type: 'assistant', do: 'takeBack', id: 4 },
      { type: 'assistant', do: 'react', id: 2, reaction: 'thanks' },
      { type: 'assistant', do: 'screen' },
    ])
      expect(asMainToEngine({ ...msg, extra: 1 }), JSON.stringify(msg)).toEqual(msg);
    for (const msg of [
      { type: 'assistant', do: 'allow' },
      { type: 'assistant', do: 'answer', id: 4 },
      { type: 'assistant', do: 'sendNow', id: 4 },
      { type: 'assistant', do: 'takeBack' },
      { type: 'assistant', do: 'takeBack', id: '4' },
      { type: 'assistant', do: 'takeBack', id: 0 },
      { type: 'assistant', do: 'takeBack', id: 1.5 },
      { type: 'assistant', do: 'react', reaction: 'x'.repeat(41) },
    ])
      expect(asMainToEngine(msg), JSON.stringify(msg)).toBeUndefined();
  });

  it('reads whether macOS showed a notification, whole or not at all', () => {
    expect(asMainToEngine({ type: 'noticed', row: 7, ok: false, extra: 1 })).toEqual({
      type: 'noticed',
      row: 7,
      ok: false,
    });
    for (const msg of [
      { type: 'noticed', row: 7 },
      { type: 'noticed', row: 0, ok: true },
      { type: 'noticed', row: '7', ok: true },
      { type: 'noticed', row: 7, ok: 'yes' },
    ])
      expect(asMainToEngine(msg), JSON.stringify(msg)).toBeUndefined();
  });

  it('reads where the owner is, whole or not at all', () => {
    expect(asMainToEngine({ type: 'presence', state: 'typing', since: 1, back: 0, extra: 1 })).toEqual({
      type: 'presence',
      state: 'typing',
      since: 1,
      back: 0,
    });
    expect(asMainToEngine({ type: 'presence', state: 'away', since: 1 })).toEqual({
      type: 'presence',
      state: 'away',
      since: 1,
    });
    for (const msg of [
      { type: 'presence', state: 'here', since: 1 },
      { type: 'presence', state: 'typing' },
      { type: 'presence', state: 'typing', since: Number.NaN },
      { type: 'presence', state: 'typing', since: 1, back: 'now' },
    ])
      expect(asMainToEngine(msg), JSON.stringify(msg)).toBeUndefined();
  });

  it('reads how the assistant stands field by field, and takes what it cannot read for off', () => {
    expect(
      asEngineToMain({
        type: 'assistant',
        state: 'paused',
        waiting: 2,
        held: 1,
        going: [{ effect: 4, due: 9 }, { effect: 0, due: 9 }, { effect: 5 }, { effect: 6, due: 'soon' }, 'x'],
        recording: ['screen'],
        openAtLogin: true,
      }),
    ).toEqual({
      ...{ type: 'assistant', state: 'paused', waiting: 2, held: 1, going: [{ effect: 4, due: 9 }] },
      ...{ recording: ['screen'], openAtLogin: true },
    });
    expect(asEngineToMain({ type: 'assistant', state: 'on', waiting: -1, recording: ['camera', 'call'] })).toEqual({
      type: 'assistant',
      state: 'off',
      waiting: 0,
      held: 0,
      going: [],
      recording: ['call'],
      openAtLogin: false,
    });
  });

  it('keeps which day a summary is about, and drops one that doesn’t say', () => {
    const notice = { what: 'digest', digest: 3, count: 2, events: true, day: 'tomorrow' } as const;
    const sent = (n: object) => asEngineToMain({ type: 'notice', notice: n, details: false, way: 'silent', row: 7 });
    expect(sent(notice)).toMatchObject({ notice });
    for (const day of [undefined, 'yesterday']) expect(sent({ ...notice, day })).toBeUndefined();
  });

  it('keeps how a planned act did not go out, which its words go by', () => {
    for (const how of ['again', 'late', 'over', 'replaced', 'unreadable'] as const) {
      const notice = { what: 'failed', effect: 4, how };
      const sent = { type: 'notice', notice, details: false, way: 'silent', row: 7 };
      expect(asEngineToMain(sent)).toMatchObject({ notice });
    }
  });

  it('drops a notice it cannot read, one that names no act for its Stop, and one without its row', () => {
    for (const notice of [
      { what: 'held', due: 1 },
      { what: 'held', effect: 'x', due: 1 },
      { what: 'held', effect: 4 },
      { what: 'unknown' },
      { what: 'failed' },
      { what: 'failed', effect: 4, how: 'sent' },
      { what: 'source', source: 'diary' },
      { what: 'waiting', count: 0 },
      { what: 'allowed', effect: 4 },
      'held',
    ])
      expect(
        asEngineToMain({ type: 'notice', notice, details: false, way: 'sound', row: 7 }),
        JSON.stringify(notice),
      ).toBe(undefined);
    for (const row of [undefined, 0, '7'])
      expect(asEngineToMain({ type: 'notice', notice: HELD, details: false, way: 'sound', row })).toBeUndefined();
    // A way it can't read is the quieter one.
    expect(
      asEngineToMain({ type: 'notice', notice: { ...HELD, title: 7, again: 'yes' }, way: 'loud', row: 7 }),
    ).toEqual({
      type: 'notice',
      notice: { what: 'held', effect: 4, due: HELD.due },
      details: false,
      way: 'silent',
      row: 7,
    });
  });
});

describe('the menu bar', () => {
  const send = vi.fn<(c: TrayCommand) => void>();
  beforeEach(() => send.mockReset());
  const quiet = trayState({ waiting: 0, running: 0 }, false).status;
  const labels = (assistant?: 'pause' | 'resume') =>
    trayMenu(
      { status: quiet, conversations: NO_CONVERSATIONS, ...(assistant && { assistant }) },
      '/Users/me',
      send,
    ).map((m) => m.label ?? '-');

  it('has Pause the Assistant above Quit while it works, and Resume while it is paused', () => {
    expect(assistantItem('working')).toBe('pause');
    expect(assistantItem('starting')).toBe('pause');
    expect(assistantItem('elsewhere')).toBe('pause');
    expect(assistantItem('paused')).toBe('resume');
    expect(labels('pause').slice(-2)).toEqual(['Pause the Assistant', 'Quit Quail']);
    expect(labels('resume').slice(-2)).toEqual(['Resume the Assistant', 'Quit Quail']);
    const menu = trayMenu({ status: quiet, conversations: NO_CONVERSATIONS, assistant: 'pause' }, '/Users/me', send);
    (menu[menu.length - 2].click as () => void)();
    expect(send.mock.calls).toEqual([['pauseAssistant']]);
  });

  it('says when each held act goes out, with a Stop that takes back that one, and names none of them', () => {
    const going = [
      { effect: 4, due: at(14, 32) },
      { effect: 9, due: at(14, 40) },
    ];
    const menu = trayMenu({ status: quiet, conversations: NO_CONVERSATIONS, going }, '/Users/me', send, NOON);
    expect(menu.map((m) => m.label ?? '-').slice(0, 6)).toEqual([
      quiet,
      '-',
      'Going out at 14:32',
      'Stop',
      'Going out at 14:40',
      'Stop',
    ]);
    expect(menu[2].enabled).toBe(false);
    (menu[5].click as () => void)();
    expect(send.mock.calls).toEqual([[{ kind: 'stopHeld', effect: 9 }]]);
    expect(labels().join()).not.toContain('Going out');
    // One planned for a time that waits for quail long after it.
    const late = trayMenu(
      { status: quiet, conversations: NO_CONVERSATIONS, going: [{ effect: 4, due: NOON - 20 * 60_000 }] },
      ...(['/Users/me', send, NOON] as const),
    );
    expect(late[2].label).toBe('Goes out as soon as Quail can');
  });

  it('has neither while the assistant is off', () => {
    expect(assistantItem('off')).toBeUndefined();
    expect(labels()).not.toContain('Pause the Assistant');
    expect(labels()).not.toContain('Resume the Assistant');
  });

  it('shows a glyph of its own while something records, whatever else there is', () => {
    expect(trayState({ waiting: 2, running: 1 }, true, true)).toMatchObject({
      glyph: 'recording',
      title: '2',
      tooltip: 'Quail: recording · 1 running · 2 waiting',
    });
    expect(trayState({ waiting: 0, running: 0 }, false, false).glyph).toBe('idle');
    const dot = glyphPixels('recording', GLYPH_POINTS);
    const alpha = (x: number, y: number) => dot[(y * GLYPH_POINTS + x) * 4 + 3];
    // A dot in the middle, and no ring around it: like none of the other glyphs.
    expect(alpha(7, 7)).toBe(255);
    expect(alpha(2, 7)).toBe(0);
  });
});

describe('opening at login', () => {
  const APP = '/Applications/Quail.app';

  it('is a launch agent that opens the app in the background when the owner logs in', () => {
    setOpenAtLogin(true, APP);
    expect(openAgentPath()).toBe(join(homedir(), 'Library', 'LaunchAgents', `${OPEN_LABEL}.plist`));
    const plist = readFileSync(openAgentPath(), 'utf8');
    expect(plist).toContain('<string>fly.quail.open</string>');
    expect(plist).toContain(
      '<array>\n<string>/usr/bin/open</string>\n<string>-g</string>\n<string>-a</string>\n<string>/Applications/Quail.app</string>\n</array>',
    );
    expect(plist).toContain('<key>RunAtLoad</key>\n<true/>');
    expect(plist).not.toContain('StartCalendarInterval');
  });

  it.runIf(process.platform === 'darwin')('is a file macOS reads as the agent it means', () => {
    setOpenAtLogin(true, APP);
    const read = JSON.parse(
      execFileSync('plutil', ['-convert', 'json', '-o', '-', openAgentPath()], { encoding: 'utf8' }),
    );
    expect(read).toMatchObject({
      Label: OPEN_LABEL,
      ProgramArguments: ['/usr/bin/open', '-g', '-a', APP],
      RunAtLoad: true,
    });
    expect(read).not.toHaveProperty('StartCalendarInterval');
  });

  it('is written again only when it would say something else, and taken away when turned off', () => {
    setOpenAtLogin(true, APP);
    writeFileSync(openAgentPath(), 'as it was');
    setOpenAtLogin(true, APP);
    expect(readFileSync(openAgentPath(), 'utf8')).toContain('RunAtLoad');
    setOpenAtLogin(false, APP);
    expect(existsSync(openAgentPath())).toBe(false);
    setOpenAtLogin(false, APP);
    expect(existsSync(openAgentPath())).toBe(false);
  });

  it('opens nothing that is not an app', () => {
    for (const app of ['Quail.app', '/bin/sh', '/Applications/Quail.app/../../bin/sh -c'])
      expect(() => setOpenAtLogin(true, app), app).toThrow(/isn't the path of an app/);
  });

  it("finds the app's bundle from its executable", () => {
    expect(appBundleOf('/Applications/Quail.app/Contents/MacOS/Quail')).toBe(APP);
    for (const exe of [
      '/usr/local/bin/electron',
      'Quail.app/Contents/MacOS/Quail',
      '/Applications/Quail/Contents/MacOS/Q',
    ])
      expect(appBundleOf(exe), exe).toBeUndefined();
  });
});

describe('the engine of the app', () => {
  let engine: Engine | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await engine?.shutdown();
    engine = undefined;
  });

  /** What a fake desk does wrong: its view throws this many times, its takeBack says no or throws. */
  interface Faults {
    viewThrows?: number;
    takeBack?: Told | 'throws';
  }

  /** A desk that notes what it is asked, and shows `view`, which a test may change. */
  function fakeDesk(view: Partial<AssistantView>, faults: Faults) {
    const asked: unknown[][] = [];
    const told = (text: string): Told => ({ ok: true, text });
    /** Notes what it was asked, and gives `answer`. */
    const noting =
      (answer: unknown) =>
      (...args: unknown[]) => {
        asked.push(args);
        return answer;
      };
    const desk = {
      view: () => {
        if (faults.viewThrows) {
          faults.viewThrows--;
          throw new Error('database is locked');
        }
        return noting({ state: 'working', waiting: [], questions: [], held: [], recording: [], ...view })('view');
      },
      pause: (o: unknown) => noting(told('Paused.'))('pause', o),
      resume: (on: unknown) => noting(told('Quail goes on.'))('resume', on),
      takeBack: async (id: unknown, on: unknown) => {
        if (faults.takeBack === 'throws') throw new Error('the database is closed');
        return noting(faults.takeBack ?? told('Stopped.'))('takeBack', id, on);
      },
    } as unknown as Desk;
    return { desk, asked };
  }

  function start(
    o: { config?: Config; view?: Partial<AssistantView>; faults?: Faults; inBar?: readonly number[] } = {},
  ) {
    vi.useRealTimers();
    const posted: EngineToMain[] = [];
    let handler: (msg: MainToEngine) => void = () => {};
    const pokes: string[] = [];
    const refused: number[] = [];
    const pressed: unknown[][] = [];
    const given: { parts?: KeeperParts } = {};
    /** What the fake keeper says of itself, which a test may change. */
    const keeper: { state: Keeper['state'] } = { state: 'working' };
    const view = o.view ?? {};
    const { desk, asked } = fakeDesk(view, o.faults ?? {});
    const config = o.config ?? settings();
    const doorbell = { looks: 0, stopped: false };
    engine = startEngine({
      config,
      settings: () => config,
      parent: { post: (msg) => posted.push(structuredClone(msg)), onMessage: (fn) => (handler = fn) },
      roots: [homedir()],
      closeDb: () => {},
      log: () => {},
      makeDesk: () => desk,
      makeDoorbell: () => ({
        post: () => {},
        reaches: false,
        look: () => void doorbell.looks++,
        stop: async () => void (doorbell.stopped = true),
      }),
      refuseNotice: (row) => void refused.push(row),
      pressNudge: (id, how) => {
        pressed.push([id, how]);
        return { ok: true, text: 'Quail tells you again later.' };
      },
      heldInBar: () => o.inBar ?? [],
      startKeeper: (_config, parts): Keeper => {
        given.parts = parts;
        return {
          get state() {
            return keeper.state;
          },
          start: () => {},
          poke: (why) => void pokes.push(why),
          lookAt: () => {},
          stop: async () => {},
        };
      },
    });
    // What the main process sends crosses the boundary and is read as the engine reads it.
    const send = (msg: unknown) => {
      const read = asMainToEngine(structuredClone(msg));
      if (read) handler(read);
    };
    const parts = () => given.parts as KeeperParts;
    return { posted, send, asked, pokes, refused, pressed, view, keeper, parts, doorbell };
  }

  const waitFor = async <T>(pick: () => T | undefined, what: string): Promise<T> => {
    const deadline = Date.now() + 5_000;
    for (;;) {
      const found = pick();
      if (found !== undefined) return found;
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it('has the phone told at once where the owner is, through the keeper’s own doorbell, which ends at quit', async () => {
    const { send, parts, doorbell } = start();
    expect(parts().doorbell).toBeDefined();
    const before = doorbell.looks;
    send({ type: 'presence', state: 'locked', since: Date.now() });
    expect(doorbell.looks).toBe(before + 1);
    send({ type: 'resumed' });
    expect(doorbell.looks).toBe(before + 2);
    await engine?.shutdown();
    expect(doorbell.stopped).toBe(true);
  });

  it('has Stop in a notification reach takeBack, at the Mac, for the act it names', async () => {
    const { posted, send, asked, parts } = start();
    parts().show(HELD, 'sound', 7);
    const notice = posted.find((m) => m.type === 'notice');
    const read = asEngineToMain(notice);
    if (read?.type !== 'notice') throw new Error('no notice');
    const pressed = noticePressed(assistantNotification(read), 0);
    if (!pressed || pressed === 'open') throw new Error('Stop asks for nothing');
    send(pressed.tell);
    await waitFor(() => asked.find(([what]) => what === 'takeBack'), 'takeBack');
    expect(asked.filter(([what]) => what !== 'view')).toEqual([['takeBack', 4, 'desktop']]);
  });

  it('has Later and Not this kind in a notification reach the nudge it names, and the keeper look again', async () => {
    const { posted, send, pressed, pokes, parts } = start();
    parts().show(NUDGE, 'silent', 7);
    const read = asEngineToMain(posted.find((m) => m.type === 'notice'));
    if (read?.type !== 'notice') throw new Error('no notice');
    for (const button of [0, 1]) {
      const asked = noticePressed(assistantNotification(read), button);
      if (!asked || asked === 'open') throw new Error('the button asks for nothing');
      send(asked.tell);
    }
    await waitFor(() => (pressed.length === 2 ? pressed : undefined), 'both presses');
    expect(pressed).toEqual([
      [31, 'later'],
      [31, 'quiet'],
    ]);
    expect(pokes).toContain('row');
    // Nothing else a reaction could say does anything.
    for (const reaction of ['thanks', 'done', 'sooner', 'allow'])
      send({ type: 'assistant', do: 'react', id: 31, reaction });
    send({ type: 'assistant', do: 'react', reaction: 'later' });
    await new Promise((r) => setTimeout(r, 20));
    expect(pressed).toHaveLength(2);
  });

  it('pauses and resumes from the menu bar, and lets no message do more', async () => {
    const { send, asked } = start();
    send({ type: 'assistant', do: 'pause' });
    send({ type: 'assistant', do: 'resume' });
    for (const what of ['react', 'screen', 'answer', 'allow', 'sendNow']) send({ type: 'assistant', do: what, id: 4 });
    await new Promise((r) => setTimeout(r, 20));
    expect(asked.filter(([what]) => what !== 'view')).toEqual([
      ['pause', {}],
      ['resume', 'desktop'],
    ]);
  });

  it('shows nothing a feature asks for by itself: it asks the gate, and the keeper looks at once', () => {
    vi.stubEnv('QUAIL_DB', join(realTempDir('engine-notices'), 'quail.db'));
    try {
      const { posted, parts, pokes } = start();
      parts().notify(WAITING);
      parts().notify(SOURCE);
      expect(posted.filter((m) => m.type === 'notice')).toEqual([]);
      expect(openNotices().map((r) => [r.name, r.notice])).toEqual([
        ['waiting', WAITING],
        ['source:calendar', SOURCE],
      ]);
      expect(pokes).toEqual(['row', 'row']);
    } finally {
      closeDb();
      vi.unstubAllEnvs();
    }
  });

  it('puts up what the gate let through, with its way and its row, and names nothing', () => {
    const { posted, parts } = start();
    parts().show(WAITING, 'silent', 7);
    parts().show(SOURCE, 'sound', 8);
    expect(posted.filter((m) => m.type === 'notice')).toEqual([
      { type: 'notice', notice: { what: 'waiting', count: 1 }, details: false, way: 'silent', row: 7 },
      { type: 'notice', notice: SOURCE, details: false, way: 'sound', row: 8 },
    ]);
  });

  it('counts no interruption for one macOS says it did not show', () => {
    const { parts, send, refused } = start();
    parts().show(WAITING, 'sound', 7);
    parts().show(SOURCE, 'sound', 8);
    send({ type: 'noticed', row: 7, ok: true });
    send({ type: 'noticed', row: 8, ok: false });
    expect(refused).toEqual([8]);
    // A second answer changes nothing.
    send({ type: 'noticed', row: 7, ok: false });
    expect(refused).toEqual([8]);
  });

  it('takes one nobody answered for in 10 seconds for one that was shown, since macOS may say neither', () => {
    const { parts, send, refused } = start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    parts().show(UNKNOWN, 'sound', 9);
    vi.advanceTimersByTime(NOTICED_MS);
    send({ type: 'noticed', row: 9, ok: false });
    expect(refused).toEqual([]);
  });

  it('takes the owner for away until the main process says where they are, and looks again when it does', () => {
    const { send, parts, pokes } = start();
    expect(parts().presence()?.state).toBe('locked');
    send({ type: 'presence', state: 'typing', since: 5, back: 5 });
    expect(parts().presence()).toEqual({ state: 'typing', since: 5, back: 5 });
    expect(pokes).toEqual(['row']);
    send({ type: 'presence', state: 'nowhere', since: 6 });
    expect(parts().presence()).toEqual({ state: 'typing', since: 5, back: 5 });
  });

  it('takes the owner who is here again after locked or away for one who came back, when the message says not', () => {
    const { send, parts } = start();
    send({ type: 'presence', state: 'typing', since: 5 });
    expect(parts().presence()).toEqual({ state: 'typing', since: 5, back: 5 });
    send({ type: 'presence', state: 'pause', since: 6 });
    expect(parts().presence()).toEqual({ state: 'pause', since: 6 });
    send({ type: 'presence', state: 'away', since: 7 });
    send({ type: 'presence', state: 'pause', since: 8 });
    expect(parts().presence()).toEqual({ state: 'pause', since: 8, back: 8 });
    // What the main process says it came back at stays.
    send({ type: 'presence', state: 'locked', since: 9 });
    send({ type: 'presence', state: 'typing', since: 10, back: 9 });
    expect(parts().presence()).toEqual({ state: 'typing', since: 10, back: 9 });
  });

  it('takes the owner for locked again once the keeper is off, until it is told anew', () => {
    const { send, parts, keeper } = start();
    send({ type: 'presence', state: 'typing', since: 5, back: 5 });
    parts().changed();
    expect(parts().presence()?.state).toBe('typing');
    keeper.state = 'off';
    parts().changed();
    expect(parts().presence()?.state).toBe('locked');
    keeper.state = 'starting';
    parts().changed();
    expect(parts().presence()?.state).toBe('locked');
  });

  it('tells the main process how the assistant stands when that changed', async () => {
    const view = { state: 'paused' as const, held: [{}, {}] as AssistantView['held'], recording: ['screen' as const] };
    const { posted, parts } = start({ config: settings({ openAtLogin: true }), view });
    expect(posted[0]).toMatchObject({ type: 'ready', openAtLogin: true });
    parts().changed();
    parts().changed();
    const said = await waitFor(() => posted.find((m) => m.type === 'assistant'), 'the assistant');
    expect(said).toEqual({
      type: 'assistant',
      state: 'paused',
      waiting: 0,
      held: 2,
      going: [],
      recording: ['screen'],
      openAtLogin: true,
    });
    await new Promise((r) => setTimeout(r, 600));
    expect(posted.filter((m) => m.type === 'assistant')).toHaveLength(1);
  });

  const assistantSaid = (posted: EngineToMain[]) => posted.filter((m) => m.type === 'assistant');

  it('tells the menu bar of every act a trusted yes holds, and of three others at most', async () => {
    // Four trusted ones, whose notice went to the menu bar alone, and three on trial that go out sooner.
    const dues = [at(14, 50), at(14, 51), at(14, 52), at(14, 53), at(14, 10), at(14, 11), at(14, 12), at(14, 13)];
    const held = dues.map((due, i) => ({ id: i + 1, due })) as AssistantView['held'];
    const { posted, parts } = start({ view: { held }, inBar: [1, 2, 3, 4] });
    parts().changed();
    const said = await waitFor(() => assistantSaid(posted)[0], 'the assistant');
    expect(said).toMatchObject({
      going: [5, 6, 7, 1, 2, 3, 4].map((effect) => ({ effect, due: dues[effect - 1] })),
    });
    // The main process keeps every one of them.
    expect(asEngineToMain(structuredClone(said))).toMatchObject({ going: said.type === 'assistant' && said.going });
  });

  it('tells the menu bar when each held act goes out, soonest first, three at most', async () => {
    const dues = [at(14, 40), undefined, at(14, 32), at(15), at(16)];
    const held = dues.map((due, i) => ({ id: i + 1, ...(due !== undefined && { due }) })) as AssistantView['held'];
    const { posted, parts } = start({ view: { held } });
    parts().changed();
    expect(await waitFor(() => assistantSaid(posted)[0], 'the assistant')).toMatchObject({
      held: 5,
      going: [
        { effect: 3, due: at(14, 32) },
        { effect: 1, due: at(14, 40) },
        { effect: 4, due: at(15) },
      ],
    });
  });
  const recordingScreen = () => ({ recording: ['screen' as const] });

  it('tells a change within half a second while something records, not at the next look for the recording', async () => {
    const { posted, parts, view } = start({ view: recordingScreen() });
    parts().changed();
    await waitFor(() => assistantSaid(posted)[0], 'the first');
    Object.assign(view, { state: 'paused', recording: [] });
    const changed = Date.now();
    parts().changed();
    const second = await waitFor(() => assistantSaid(posted)[1], 'the change');
    expect(Date.now() - changed).toBeLessThan(1_500);
    expect(second).toMatchObject({ state: 'paused', recording: [] });
  });

  it('looks again soon when the database could not be read, and says whether to open at login all the same', async () => {
    const { posted, parts } = start({ config: settings({ openAtLogin: true }), faults: { viewThrows: 1 } });
    parts().changed();
    // The page can't be drawn, but that the app opens at login is known without it.
    const first = await waitFor(() => assistantSaid(posted)[0], 'what is known');
    expect(first).toMatchObject({ openAtLogin: true });
    const second = await waitFor(() => assistantSaid(posted)[1], 'a look that worked');
    expect(second).toMatchObject({ state: 'working', openAtLogin: true });
  });

  it('takes the app out of the login items when that is turned off, with a database that never answers', async () => {
    const config = settings({ openAtLogin: true });
    const { posted, parts } = start({ config, faults: { viewThrows: Number.POSITIVE_INFINITY } });
    parts().changed();
    await waitFor(() => assistantSaid(posted)[0], 'on');
    config.assistant.openAtLogin = false;
    parts().changed();
    expect(await waitFor(() => assistantSaid(posted)[1], 'off')).toMatchObject({ openAtLogin: false });
  });

  it.each<[string, Faults['takeBack']]>([
    ['it had already gone out', { ok: false, text: 'It had already gone out.' }],
    ['the desk failed', 'throws'],
  ])('says so when a Stop could not stop it: %s', async (_, takeBack) => {
    const { posted, send } = start({ faults: { takeBack } });
    send({ type: 'assistant', do: 'takeBack', id: 4 });
    expect(await waitFor(() => posted.find((m) => m.type === 'stopFailed'), 'the follow-up')).toEqual({
      type: 'stopFailed',
    });
  });

  it('says nothing more when the Stop stopped it', async () => {
    const { posted, send, asked } = start();
    send({ type: 'assistant', do: 'takeBack', id: 4 });
    await waitFor(() => asked.find(([what]) => what === 'takeBack'), 'takeBack');
    await new Promise((r) => setTimeout(r, 20));
    expect(posted.map((m) => m.type)).not.toContain('stopFailed');
  });

  it('says a Stop could not stop it while the engine quits', async () => {
    const { posted, send, asked } = start();
    const quitting = engine?.shutdown();
    send({ type: 'assistant', do: 'takeBack', id: 4 });
    await quitting;
    expect(asked.filter(([what]) => what === 'takeBack')).toEqual([]);
    expect(posted.map((m) => m.type)).toContain('stopFailed');
  });

  it('reads nothing of the assistant and tells nothing while it is off', async () => {
    const { posted, parts, asked, refused } = start({ config: settings({ on: false, openAtLogin: true }) });
    parts().changed();
    parts().show(HELD, 'sound', 7);
    await new Promise((r) => setTimeout(r, 600));
    expect(asked).toEqual([]);
    expect(posted.map((m) => m.type)).toEqual(['ready']);
    expect(refused).toEqual([7]);
    expect(posted[0]).not.toHaveProperty('openAtLogin');
  });
});
