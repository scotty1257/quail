import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { STEER_CONTEXT, WORK_CUT_SHORT } from '../src/agent/steer';
import type { Config } from '../src/config';
import { LET_GO_MS } from '../src/interaction/heldkey';
import { setKeyPace } from '../src/ui/keyinput';
import { APPROVAL_GRACE_MS } from '../src/ui/typeahead';
import type * as Voice from '../src/voice';
import { FakeOllama, type FakeRequest, held, type Reply } from './fake-ollama';
import { fullscreenApp, until, wait } from './fullscreen-app';
import { tempDir } from './helpers';

/*
 * Enter again in the terminal app, on the empty box while quail works: the waiting message goes in at the next step.
 */
const notified: string[][] = [];
vi.mock('../src/voice', async (original) => ({
  ...(await original<typeof Voice>()),
  notify: (...said: string[]) => void notified.push(said),
}));

const fake = new FakeOllama();
beforeAll(() => fake.start());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fake.close();
});
beforeEach(async () => {
  await fake.idle();
  fake.reset();
  notified.length = 0;
  const dir = tempDir('app-steer');
  vi.stubEnv('QUAIL_CONFIG_DIR', dir);
  vi.stubEnv('QUAIL_DATA_DIR', dir);
  vi.stubEnv('QUAIL_DB', `${dir}/t.db`);
  setKeyPace(PACE);
});
afterEach(() => setKeyPace(undefined));

const [UP, ESC, ENTER] = ['\x1b[A', '\x1b', '\r'];
const HOW = 'enter to send it now';
const PAUSE = `pause, then ${HOW}`;
/** A keyboard at which presses a second apart can't be one held down, and a busy test machine still tells them. */
const PACE = { first: 3000, every: 500 };
/** How long after another Enter one is a press of its own there. */
const APART_MS = 1000;
const GOES_IN = 'goes in after this step: ';
const call = (name: string, args: Record<string, unknown>): Reply => ({
  tool_calls: [{ function: { name, arguments: args } }],
});

/** The requests of the conversation itself, and what the owner's messages in the last one say. */
const turns = () => fake.requests.filter((r) => r.tools?.length);
const has = (r: FakeRequest | undefined, text: string) => !!r?.messages.some((m) => m.content.includes(text));

/**
 * The app in a turn that began with "go": its model calls `step`, once `answer` is released, and then goes on.
 * `after`: what it answers once it has read `step`'s result.
 */
async function working(
  step: Reply = call('list_files', {}),
  ui: Partial<Config['ui']> = {},
  hooks: Config['hooks'] = [],
) {
  const answer = held();
  fake.responder = (req) => {
    if (!req.tools?.length) return { content: 'Title' };
    if (!req.messages.some((m) => m.role === 'tool')) return { ...step, until: answer.until };
    return { content: has(req, 'use tabs') ? 'Tabs it is.' : 'Went on.' };
  };
  const a = await fullscreenApp(fake, { columns: 110, rows: 30, mode: 'code', ui, hooks });
  await a.run('go');
  await until(() => turns().length === 1, 'the turn');
  return { ...a, release: answer.release };
}
type App = Awaited<ReturnType<typeof working>>;

/** Queues `text` as a person types it, and lets the Enter go. */
async function queue(a: App, text = 'use tabs') {
  await a.run(text);
  await until(() => a.has(`queued: ${text}`), 'the message to wait');
  await wait(APART_MS);
}

describe('Enter on the empty box, with a message waiting while a turn runs', { timeout: 30_000 }, () => {
  it('sends it in at the next step, and the row says how and then that it goes', async () => {
    const a = await working();
    try {
      await queue(a);
      expect(a.has(`⧗ queued: use tabs · ${HOW} · ↑ to edit`)).toBe(true);
      await a.press(ENTER);
      await until(() => a.has(`⧗ ${GOES_IN}use tabs · ↑ to edit`), 'the row to say so');
      expect(a.has(HOW)).toBe(false);
      a.release();
      await until(() => a.has('Tabs it is.'), 'the answer');
      expect(turns()).toHaveLength(2);
      expect(has(turns()[1], STEER_CONTEXT)).toBe(true);
      const screen = a.screen().join('\n');
      expect(screen).not.toContain('Interrupted');
      expect(screen).not.toContain('Went on.');
      // What the first turn did stands in front of the message.
      expect(screen.search(/● List .*0 entries[\s\S]*┃ use tabs[\s\S]*Tabs it is/)).toBeGreaterThan(0);
      expect(a.has('⧗')).toBe(false);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('sends only that one in: the others wait for its turn', async () => {
    const a = await working();
    try {
      await queue(a);
      await a.run('and run the tests');
      await until(() => a.has('queued: and run'), 'the second one');
      await wait(APART_MS);
      await a.press(ENTER);
      await until(() => a.has(`${GOES_IN}use tabs`) && a.has('queued: and run the tests · ↑ to edit'), 'the rows');
      a.release();
      await until(() => turns().length === 3, 'the last turn');
      expect(has(turns()[1], 'and run the tests')).toBe(false);
      expect(turns()[2].messages.at(-1)?.content).toContain('and run the tests');
      expect(turns()[2].messages.at(-1)?.content).not.toContain(STEER_CONTEXT);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('rings once the work is done, not where the message cut it', async () => {
    const a = await working(undefined, { notify: true, notifyStyle: 'bell', notifyAfter: 0 });
    const bells = () => a.writes.filter((w) => w === '\x07').length;
    try {
      await queue(a);
      await a.press(ENTER);
      a.release();
      await until(() => a.has('Tabs it is.') && a.has('last turn'), 'the answer');
      await until(() => bells() > 0, 'the bell');
      await wait(100);
      expect(turns()).toHaveLength(2);
      expect(bells()).toBe(1);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('only goes back to the end of a conversation that was scrolled up', async () => {
    const a = await working();
    try {
      await queue(a);
      a.resize(110, 14);
      await wait(200);
      await a.press('\x1b[5~');
      await a.press(ENTER);
      await wait(100);
      expect(a.has(GOES_IN)).toBe(false);
      // Held down, the same press comes again now that the end is on screen.
      for (let i = 0; i < 4; i++) await a.press(ENTER);
      await wait(100);
      expect(a.has(GOES_IN)).toBe(false);
      await wait(APART_MS);
      await a.press(ENTER);
      await until(() => a.has(GOES_IN), 'the mark');
      a.release();
      await until(() => a.has('Tabs it is.'), 'the answer');
    } finally {
      a.release();
      a.stop();
    }
  });

  it('is no Enter that is still held from queueing it, or read twice', async () => {
    const a = await working();
    try {
      await a.press('use tabs\r\r');
      for (let i = 0; i < 5; i++) await a.press(ENTER);
      // It was no use, so the row says what is.
      await until(() => a.has(`queued: use tabs · ${PAUSE}`), 'the message to wait');
      a.release();
      await until(() => a.has('Tabs it is.'), 'the answer');
      expect(a.has('Went on.')).toBe(true);
      expect(has(turns().at(-1), STEER_CONTEXT)).toBe(false);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('says to pause first where nothing tells a second press from a held key, and then goes by that', async () => {
    setKeyPace(undefined);
    const a = await working();
    try {
      await a.run('use tabs');
      await until(() => a.has(`queued: use tabs · ${PAUSE}`), 'the message to wait');
      await a.press(ENTER);
      await wait(100);
      expect(a.has(GOES_IN)).toBe(false);
      await wait(LET_GO_MS + 50);
      await a.press(ENTER);
      await until(() => a.has(GOES_IN), 'the mark');
      a.release();
      await until(() => a.has('Tabs it is.'), 'the answer');
    } finally {
      a.release();
      a.stop();
    }
  });

  it('rings by the time of all the work, and by its own when the message is sent again', async () => {
    const a = await working(undefined, { notify: true, notifyStyle: 'bell', notifyAfter: 1 });
    const bells = () => a.writes.filter((w) => w === '\x07').length;
    try {
      // The first turn alone is long enough; the second one answers at once.
      await queue(a);
      await a.press(ENTER);
      a.release();
      await until(() => a.has('Tabs it is.') && a.has('last turn'), 'the answer');
      // The frame after the bell is the first one with nothing at work.
      const rung = () => a.writes.indexOf('\x07');
      await until(() => rung() >= 0 && a.writes.slice(rung()).some((w) => w.includes('last turn')), 'the bell');
      // Sent again, the message still carries the work on, but the time that took is over.
      await a.run('/retry');
      await until(() => turns().length === 3 && a.has('Retrying') && a.has('Tabs it is.'), 'the message again');
      expect(has(turns()[2], STEER_CONTEXT)).toBe(true);
      await wait(300);
      expect(bells()).toBe(1);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('says after how long the work stopped, and why, when the message is refused', async () => {
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    const block = 'if grep -q tabs; then echo "not that" >&2; exit 2; fi';
    const ui = { notify: true, notifyStyle: 'system', notifyAfter: 1 } as const;
    const a = await working(undefined, ui, [{ event: 'UserPromptSubmit', command: block }]);
    try {
      await queue(a);
      await a.press(ENTER);
      a.release();
      await until(() => notified.length > 0, 'the notification');
      const [[title, subtitle, body], ...others] = notified;
      expect(others).toEqual([]);
      expect([title, subtitle.split(' · ')[0]]).toEqual(['quail', expect.stringMatching(/^Stopped after [1-9]/)]);
      expect(body).toBe(`A UserPromptSubmit hook blocked this message: not that. ${WORK_CUT_SHORT}`);
      expect(turns()).toHaveLength(1);
    } finally {
      platform.mockRestore();
      a.release();
      a.stop();
    }
  });

  it('lets ↑ take it back, also once it is marked', async () => {
    const a = await working();
    try {
      await queue(a);
      await a.press(ENTER);
      await until(() => a.has(GOES_IN), 'the mark');
      await a.press(UP);
      await until(() => a.has('› use tabs') && !a.has('⧗'), 'the message in the box');
      a.release();
      await until(() => a.has('Went on.'), 'the turn to go on');
      expect(turns()).toHaveLength(2);
      expect(has(turns()[1], 'use tabs')).toBe(false);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('is left with the message as an ordinary one when Esc stops the turn', async () => {
    const a = await working();
    try {
      await queue(a);
      await a.press(ENTER);
      await until(() => a.has(GOES_IN), 'the mark');
      await a.press(ESC);
      await until(() => turns().length === 2, 'the next turn');
      expect(a.has('Interrupted')).toBe(true);
      expect(has(turns()[1], 'use tabs')).toBe(true);
      expect(has(turns()[1], STEER_CONTEXT)).toBe(false);
    } finally {
      a.release();
      a.stop();
    }
  });

  it('says why a shell command that waits can’t go in, and leaves it', async () => {
    const a = await working();
    try {
      await a.run('!echo hello');
      await until(() => a.has('queued: ! echo hello'), 'the command to wait');
      expect(a.has(HOW)).toBe(false);
      await wait(LET_GO_MS + 50);
      await a.press(ENTER);
      await until(() => a.has("A shell command sends nothing to the model, so it can't go in now"), 'the reason');
      expect(a.has('queued: ! echo hello')).toBe(true);
    } finally {
      a.release();
      a.stop();
    }
  });
});

describe('Enter while a message waits and quail asks something', { timeout: 30_000 }, () => {
  const COMMAND = 'touch marker.txt';
  const asks = () => working(call('run_command', { command: COMMAND }));
  const ANSWERS = '❯ 1. Yes';

  it('does not answer it when it was meant for the message', async () => {
    const a = await asks();
    try {
      await queue(a);
      a.release();
      await until(() => a.has(ANSWERS), 'the approval');
      // Pressed for the row that was there a moment ago.
      await a.press(ENTER);
      await wait(100);
      expect(a.has(ANSWERS)).toBe(true);
      expect(a.has(HOW)).toBe(false);
    } finally {
      a.release();
      a.stop();
    }
  });

  it.each([
    ['yes', '1', true],
    ['no', ESC, false],
  ])('waits for the answer: %s', async (_answer, key, goesIn) => {
    const a = await asks();
    try {
      await queue(a);
      await a.press(ENTER);
      await until(() => a.has(GOES_IN), 'the mark');
      a.release();
      await until(() => a.has(ANSWERS), 'the approval');
      expect(a.has(GOES_IN)).toBe(true);
      expect(turns()).toHaveLength(1);
      await wait(APPROVAL_GRACE_MS + 100);
      await a.press(key);
      await until(() => turns().length === 2 && a.has('Tabs it is.'), 'the turn of the message');
      expect(has(turns()[1], STEER_CONTEXT)).toBe(goesIn);
    } finally {
      a.release();
      a.stop();
    }
  });
});

describe('Enter on the empty box when no turn runs', { timeout: 30_000 }, () => {
  it('offers nothing for what waits behind a !cmd', async () => {
    const a = await fullscreenApp(fake, { columns: 110, rows: 30, mode: 'code' });
    fake.responder = (req) => ({ content: req.tools?.length ? 'Answered.' : 'Title' });
    try {
      await a.run('!sleep 2');
      await a.run('use tabs');
      await until(() => a.has('queued: use tabs · ↑ to edit'), 'the message to wait');
      await wait(LET_GO_MS + 50);
      await a.press(ENTER);
      expect(a.has('queued: use tabs · ↑ to edit')).toBe(true);
      await until(() => a.has('Answered.'), 'the answer');
      expect(has(turns()[0], STEER_CONTEXT)).toBe(false);
    } finally {
      a.stop();
    }
  });
});
