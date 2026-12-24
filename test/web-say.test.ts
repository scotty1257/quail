import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ComposerDeps, createComposer } from '../web/src/composing';
import { Composer } from '../web/src/views/Composer';
import { getReadAloud, setReadAloud } from '../web/src/voice/readaloud';
import { sayHere } from '../web/src/voice/say';

/*
 * /say on a page. The page speaks, on the device it is open on, so it answers the command itself: the engine never
 * hears of it, no other device changes, and it says it is on only when this page can speak.
 */

const hush = vi.fn();
const say = (arg: string, voice = true) => sayHere(arg, { voice, hush });

beforeEach(() => {
  setReadAloud(false, undefined);
  hush.mockClear();
});
afterEach(() => setReadAloud(false, undefined));

describe('sayHere', () => {
  it('turns the switch on this device on and off, bare /say from what it is', () => {
    expect(say('')).toBe(
      'Finished answers are now read aloud on this device. /say stop silences one, /say turns it off.',
    );
    expect(getReadAloud()).toBe(true);
    expect(say('on')).toBe('Answers are already read aloud on this device. /say off turns it off.');
    expect(hush).not.toHaveBeenCalled();
    expect(say('')).toBe('Answers are no longer read aloud on this device, except in Talk.');
    expect(getReadAloud()).toBe(false);
    expect(hush).toHaveBeenCalledTimes(1);
    expect(say('off')).toBe('Reading answers aloud is already off on this device.');
    say('on');
    expect(getReadAloud()).toBe(true);
    say('off');
    expect(getReadAloud()).toBe(false);
  });

  it('silences an answer with stop and leaves the switch', () => {
    setReadAloud(true, undefined);
    expect(say('stop')).toBeUndefined();
    expect(hush).toHaveBeenCalledTimes(1);
    expect(getReadAloud()).toBe(true);
  });

  it('turns nothing on where quail can’t speak, and says where to look', () => {
    for (const arg of ['', 'on']) {
      expect(say(arg, false)).toBe(
        "Quail can't speak yet, so nothing was turned on. Health, under the gear, says what the voice needs.",
      );
      expect(getReadAloud()).toBe(false);
    }
    // One turned on while it could speak: never called on, and still turned off.
    setReadAloud(true, undefined);
    expect(say('on', false)).toContain("can't speak yet");
    expect(say('off', false)).toContain('no longer read aloud');
    expect(getReadAloud()).toBe(false);
  });

  it('says how to use it for any other word, and changes nothing', () => {
    expect(say('loud')).toBe('Usage: /say [on|off|stop]');
    expect(getReadAloud()).toBe(false);
  });
});

describe('/say in the message box', () => {
  function composer(o: Partial<ComposerDeps> = {}, ctx: { sessionId?: string; home?: boolean } = { sessionId: 's1' }) {
    const calls: string[] = [];
    const homeSent: string[] = [];
    const errors: string[] = [];
    const c = createComposer({
      connection: {
        request: (async (method: string) => {
          calls.push(method);
          return {};
        }) as never,
      },
      onError: (m) => errors.push(m),
      say: (arg) => say(arg),
      ...o,
    });
    const onSend = ctx.home ? async (text: string) => void homeSent.push(text) : undefined;
    c.setContext({ sessionId: ctx.sessionId, held: false, queue: [], onSend });
    const enter = async (line: string) => {
      c.type(line);
      await c.submit();
      return c.getSnapshot();
    };
    return { c, enter, homeSent, errors, sent: () => calls.filter((m) => m !== 'command.list') };
  }

  it('is answered by the page: nothing is sent, the box empties, and an image waits for the next message', async () => {
    const { c, enter, sent, errors } = composer();
    c.fill({ text: '', images: ['aW1n'] });
    const snap = await enter('/say on');
    expect(getReadAloud()).toBe(true);
    expect(snap).toMatchObject({ text: '', images: ['aW1n'], note: expect.stringContaining('now read aloud') });
    expect([sent(), errors]).toEqual([[], []]);
    // The next line takes the note away, and goes to the engine as ever.
    expect((await enter('hello')).note).toBeUndefined();
    expect(sent()).toEqual(['turn.submit']);
  });

  it('starts no conversation on home', async () => {
    const { enter, homeSent } = composer({}, { home: true });
    expect((await enter('  /say  ')).note).toContain('now read aloud');
    expect(homeSent).toEqual([]);
    await enter('/sayings');
    expect(homeSent).toEqual(['/sayings']);
  });

  it('goes away when dismissed, and with the conversation it was said in', async () => {
    const { c, enter } = composer();
    await enter('/say');
    c.dismissNote();
    expect(c.getSnapshot().note).toBeUndefined();
    await enter('/say');
    expect(c.getSnapshot().note).toBeDefined();
    c.setContext({ sessionId: 's2', held: false, queue: [] });
    expect(c.getSnapshot().note).toBeUndefined();
  });

  it('is left to the edit while a message is being edited', async () => {
    const { c, enter } = composer();
    const edited: string[] = [];
    c.divert(async (text) => void edited.push(text));
    await enter('/say on');
    expect(edited).toEqual(['/say on']);
    expect(getReadAloud()).toBe(false);
  });

  it('shows its answer over the box in a place a screen reader already knows', async () => {
    const { c, enter } = composer();
    const html = () =>
      renderToStaticMarkup(
        createElement(Composer, {
          connection: { request: (async () => ({})) as never },
          controller: c,
          sessionId: 's1',
          onError: () => {},
        }),
      );
    expect(html()).toMatch(/<div class="composer-note" role="status"><\/div>/);
    await enter('/say on');
    expect(html()).toMatch(/class="composer-note" role="status">.*now read aloud on this device.*Dismiss/s);
  });
});
