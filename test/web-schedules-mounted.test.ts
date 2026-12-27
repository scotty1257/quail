import { act, createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScheduleRow } from '../src/engine/protocol/results';
import { type ConnectionState, RequestError } from '../web/src/connection';
import { routePath } from '../web/src/router';
import { LOOK_AGAIN_MS, STARTS_WITHIN_MS } from '../web/src/schedules';
import { FakeEvent } from './fake-dom';
import { fakePage } from './mounted-page';

/*
 * The app's settings page with its Scheduled questions, on a fake document, against an engine that keeps a list as the
 * real one does (the real one's answers are test/desktop-schedules.test.ts's).
 */

const page = fakePage();
let Settings: typeof import('../web/src/views/Settings');
beforeAll(async () => {
  Settings = await import('../web/src/views/Settings');
});
beforeEach(() => {
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto', getPropertyValue: () => '' }));
  vi.stubGlobal('fetch', async () => new Response('{"passkeys":[],"devices":[]}'));
});
afterEach(async () => {
  vi.useRealTimers();
  await page.close();
});
afterAll(() => vi.unstubAllGlobals());

const WEEKDAYS: ScheduleRow = {
  id: 1,
  timing: 'weekdays 8:00',
  prompt: 'What is due today?',
  next: 'next Mon 28 Dec, 08:00',
  last: 'answered Fri 25 Dec, 08:01',
  session: 'abc/1',
  wrong: false,
  started: 1_000,
};
const HOURLY: ScheduleRow = {
  ...{ id: 2, timing: 'hourly', prompt: 'Any news?', next: 'next Sun 27 Dec, 11:00' },
  ...{ last: 'failed Sun 27 Dec, 10:00: llama-server is not installed.', wrong: true, started: 2_000 },
};
const RUNS = 'The question has started. A notification says when it has answered.';
const ADDED = 'The question runs hourly, next Sun 27 Dec, 11:00. Press Run now to try it: macOS may ask.';

type Params = { id: number; when: string; question: string };

/** An engine with `rows` (null: no launchd), whose answer to a method a test can replace. */
function fakeEngine(rows: ScheduleRow[] | null) {
  const engine = {
    rows,
    asked: [] as [method: string, params: Params][],
    answers: {} as Record<string, (params: Params) => unknown>,
    of: (method: string) => engine.asked.filter(([m]) => m === method).map(([, params]) => params),
    request: (async (method: string, params: Params) => {
      engine.asked.push([method, params]);
      const own = engine.answers[method];
      if (own) return own(params);
      if (method === 'config.fields') return { fields: [] };
      if (method === 'schedules.list')
        return { schedules: engine.rows, examples: engine.rows ? ['hourly', 'daily 8:00'] : [] };
      if (method === 'schedules.run')
        return { note: RUNS, started: engine.rows?.find((r) => r.id === params.id)?.started };
      if (method === 'schedules.remove') {
        engine.rows = (engine.rows ?? []).filter((r) => r.id !== params.id);
        return { note: 'The question is removed. The conversations it made are still in your list.' };
      }
      if (method === 'schedules.add') {
        const added = {
          ...{ id: 3, timing: params.when, prompt: params.question },
          next: 'next Sun',
          last: 'not run yet',
        };
        engine.rows = [...(engine.rows ?? []), { ...added, wrong: false }];
        return { note: ADDED };
      }
      return new Promise(() => {});
    }) as never,
  };
  return engine;
}

const never = () => new Promise<never>(() => {});
const app = { openSettingsFile: () => {}, engineInfo: never, keys: never, setKey: never, removeKey: never };

/** Opens the settings page: the app's, unless `desktop` is undefined, as in a browser. */
async function open(engine: ReturnType<typeof fakeEngine>, o: Record<string, unknown> = {}) {
  await page.show(createElement(Settings.SettingsPage, { request: engine.request, desktop: app, ...o }));
}
const section = () => page.win.document.querySelector('#settings-scheduled-questions');
const rowsShown = () => section()?.querySelectorAll('[data-row="schedule"]') ?? [];
async function type(name: string, text: string) {
  const [field] = page.controls(name);
  await act(async () => {
    field.focus();
    field.value = text;
    field.dispatchEvent(new FakeEvent('input'));
  });
}
/** The sentence a field is described by, as a screen reader says it with the field. */
function saidBeside(name: string): string {
  const ids = page.controls(name)[0].getAttribute('aria-describedby')?.split(' ') ?? [];
  return ids.map((id) => page.win.document.querySelector(`#${id}`)?.textContent ?? '').join(' ');
}

describe('where the section is', () => {
  it('is in the app, after Keys, and in the list of sections', async () => {
    await open(fakeEngine([]));
    const titles = page.win.document.querySelectorAll('.settings-section').map((s) => s.getAttribute('id'));
    expect(titles.slice(-3)).toEqual(['settings-keys', 'settings-scheduled-questions', 'settings-engine']);
    expect(page.text()).toContain('No scheduled questions yet.');
  });

  it('is not on quail web, which asks the engine nothing about it', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine, { desktop: undefined });
    expect(section()).toBeFalsy();
    expect(engine.of('schedules.list')).toEqual([]);
  });

  it('is not offered on a computer that can’t run any', async () => {
    await open(fakeEngine(null));
    expect(section()).toBeFalsy();
  });

  it.each(['schedule', 'morning briefing', 'weekdays', 'launchd', 'calendar'])('is found by “%s”', async (query) => {
    await open(fakeEngine([]), { startQuery: query });
    expect(section()?.hasAttribute('hidden')).toBe(false);
  });

  it('says why the list could not be read, and reads it again on Retry', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    engine.answers['schedules.list'] = () => Promise.reject(new RequestError('unavailable', 'The database is locked.'));
    await open(engine);
    expect(page.text()).toContain("Couldn't load your scheduled questions: The database is locked.");
    engine.answers = {};
    await page.press('Retry');
    expect(rowsShown()).toHaveLength(1);
  });

  it('is read again when the connection is back', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    const told = new Set<(state: ConnectionState) => void>();
    const say = (state: ConnectionState) => told.forEach((fn) => void fn(state));
    const onState = (fn: (state: ConnectionState) => void) => {
      told.add(fn);
      fn('ready');
      return () => void told.delete(fn);
    };
    await open(engine, { connection: { onState } });
    engine.rows = [WEEKDAYS, HOURLY];
    await act(async () => say('offline'));
    await act(async () => say('ready'));
    await vi.waitFor(() => expect(rowsShown()).toHaveLength(2));
  });
});

describe('a question in the list', () => {
  it('has when it runs, its next run and how the last one went, red when something is wrong', async () => {
    await open(fakeEngine([WEEKDAYS, HOURLY]));
    const [good, bad] = rowsShown();
    expect(good.textContent).toContain('What is due today?');
    expect(good.textContent).toContain('Weekdays at 8:00 · next Mon 28 Dec, 08:00 · answered Fri 25 Dec, 08:01');
    expect(good.querySelector('.schedule-wrong')).toBeFalsy();
    expect(bad.querySelector('.schedule-wrong')?.textContent).toContain(
      'failed Sun 27 Dec, 10:00: llama-server is not',
    );
  });

  it('leads to the last answer when there is one', async () => {
    await open(fakeEngine([WEEKDAYS, HOURLY]));
    const [link, ...others] = section()?.querySelectorAll('a') ?? [];
    expect(others).toEqual([]);
    expect(link.getAttribute('href')).toBe(routePath({ page: 'conversation', id: 'abc/1' }));
    expect(link.getAttribute('aria-label')).toBe('Open answer: What is due today?');
  });

  it('shows a question as the words it has, never as markup', async () => {
    await open(fakeEngine([{ ...WEEKDAYS, prompt: '<b>bold</b> `code` [x](https://example.test)' }]));
    expect(rowsShown()[0].textContent).toContain('<b>bold</b> `code` [x](https://example.test)');
  });
});

describe('Run now', () => {
  it('says that it starts, reads the list again until the run has ended, and then no more', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const look = async () => {
      await act(async () => vi.advanceTimersByTime(LOOK_AGAIN_MS));
      await act(async () => {});
      return rowsShown()[0].textContent;
    };
    await page.press('Run now: What is due today?');
    expect(engine.of('schedules.run')).toEqual([{ id: 1 }]);
    expect(page.text()).toContain(RUNS);
    expect(rowsShown()[0].textContent).toContain('starting…');
    // A run that goes on can't be started again.
    expect(page.controls('Run now: What is due today?')[0].getAttribute('aria-disabled')).toBe('true');

    engine.rows = [{ ...WEEKDAYS, session: undefined, started: 9_000, running: true, last: 'running since 10:00' }];
    expect(await look()).toContain('running since 10:00');
    engine.rows = [{ ...WEEKDAYS, started: 9_000, last: 'answered 10:01' }];
    const ended = await look();
    expect(ended).toContain('answered 10:01');
    expect(ended).not.toContain('has started');
    const reads = engine.of('schedules.list').length;
    await look();
    expect(engine.of('schedules.list')).toHaveLength(reads);
  });

  it('waits for the new run when the question ran at its own time since the list was read', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    engine.rows = [{ ...WEEKDAYS, started: 5_000, last: 'answered 10:00' }];
    engine.answers['schedules.run'] = () => ({ note: RUNS, started: 5_000 });
    await page.press('Run now: What is due today?');
    expect(rowsShown()[0].textContent).toContain('starting…');
    expect(rowsShown()[0].textContent).toContain(RUNS);
    engine.rows = [{ ...WEEKDAYS, started: 9_000, last: 'answered 10:05' }];
    await act(async () => vi.advanceTimersByTime(LOOK_AGAIN_MS));
    expect(rowsShown()[0].textContent).toContain('answered 10:05');
  });

  it('does not look while the window is hidden, and does again once it is back', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const engine = fakeEngine([{ ...WEEKDAYS, running: true }]);
    await open(engine);
    const readsIn = async (state: string) => {
      Object.assign(page.win.document, { visibilityState: state });
      const before = engine.of('schedules.list').length;
      for (let i = 0; i < 2; i++) await act(async () => vi.advanceTimersByTime(LOOK_AGAIN_MS));
      return engine.of('schedules.list').length - before;
    };
    expect(await readsIn('hidden')).toBe(0);
    expect(await readsIn('visible')).toBe(2);
  });

  it('looks again at a run macOS started by itself, but not while the section is folded away', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const engine = fakeEngine([{ ...WEEKDAYS, running: true }]);
    await open(engine);
    /** How often the list is read while the clock goes on for a while. */
    const readsMeanwhile = async () => {
      const before = engine.of('schedules.list').length;
      for (let i = 0; i < 3; i++) await act(async () => vi.advanceTimersByTime(LOOK_AGAIN_MS));
      return engine.of('schedules.list').length - before;
    };
    expect(await readsMeanwhile()).toBe(3);
    await page.press('Scheduled questions');
    expect(await readsMeanwhile()).toBe(0);
    await page.press('Scheduled questions');
    expect(await readsMeanwhile()).toBe(3);
  });

  it('says so when macOS has not started it within a minute', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    await page.press('Run now: What is due today?');
    for (let waited = 0; waited <= STARTS_WITHIN_MS; waited += LOOK_AGAIN_MS) {
      await act(async () => vi.advanceTimersByTime(LOOK_AGAIN_MS));
      await act(async () => {});
    }
    expect(page.text()).toContain('macOS has not started the question yet. Press Run now to try again.');
    expect(page.text()).not.toContain(RUNS);
    const reads = engine.of('schedules.list').length;
    await act(async () => vi.advanceTimersByTime(3 * LOOK_AGAIN_MS));
    expect(engine.of('schedules.list')).toHaveLength(reads);
  });

  it('says in its row why it could not start', async () => {
    const engine = fakeEngine([WEEKDAYS, HOURLY]);
    engine.answers['schedules.run'] = () => Promise.reject(new RequestError('unavailable', 'It is running already.'));
    await open(engine);
    await page.press('Run now: Any news?');
    expect(rowsShown()[1].textContent).toContain('It is running already.');
    expect(rowsShown()[0].textContent).not.toContain('It is running already.');
    expect(page.controls('Run now: Any news?')[0].getAttribute('aria-disabled')).not.toBe('true');
  });
});

describe('Remove', () => {
  it('asks first, and Keep it leaves the question there', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    await page.press('Remove: What is due today?');
    expect(page.text()).toContain('Remove this question?');
    await page.press('Keep it: What is due today?');
    expect(engine.of('schedules.remove')).toEqual([]);
    expect(page.focused()).toContain('Remove');
  });

  it('removes it, says so, and leaves the keyboard on the next question', async () => {
    const engine = fakeEngine([WEEKDAYS, HOURLY]);
    await open(engine);
    await page.press('Remove: What is due today?');
    await page.press('Remove: What is due today?');
    expect(engine.of('schedules.remove')).toEqual([{ id: 1 }]);
    expect(rowsShown()).toHaveLength(1);
    expect(page.text()).toContain('The question is removed.');
    expect(page.focused()).toBe('Run now');
    // The last one: there is only the button that adds one.
    await page.press('Remove: Any news?');
    await page.press('Remove: Any news?');
    expect(page.focused()).toBe('Add a question');
  });

  it('says that a run that goes on stops with it', async () => {
    await open(fakeEngine([{ ...WEEKDAYS, running: true }]));
    await page.press('Remove: What is due today?');
    expect(page.text()).toContain('Remove this question? The run that is going on stops.');
  });

  it('says why it could not be removed, and keeps the row', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    engine.answers['schedules.remove'] = () => Promise.reject(new RequestError('unavailable', 'The disk is full.'));
    await open(engine);
    await page.press('Remove: What is due today?');
    await page.press('Remove: What is due today?');
    expect(rowsShown()[0].textContent).toContain('The disk is full.');
  });
});

describe('a press on a row that is out of date', () => {
  it('shows how the question stands when it could not be started', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    engine.rows = [{ ...WEEKDAYS, running: true, last: 'running since 10:00' }];
    engine.answers['schedules.run'] = () => Promise.reject(new RequestError('unavailable', 'It is running already.'));
    await page.press('Run now: What is due today?');
    expect(rowsShown()[0].textContent).toContain('running since 10:00');
    expect(rowsShown()[0].textContent).toContain('It is running already.');
  });

  it('reads the list again when the question could not be removed', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    engine.rows = [{ ...WEEKDAYS, last: 'answered 10:00' }];
    engine.answers['schedules.remove'] = () => Promise.reject(new RequestError('unavailable', 'The disk is full.'));
    await page.press('Remove: What is due today?');
    await page.press('Remove: What is due today?');
    expect(rowsShown()[0].textContent).toContain('answered 10:00');
    expect(rowsShown()[0].textContent).toContain('The disk is full.');
  });

  const GONE = 'The question is not in the list any more.';
  it.each(['schedules.run', 'schedules.remove'])('says under the list that one is gone: %s', async (method) => {
    const engine = fakeEngine([WEEKDAYS, HOURLY]);
    await open(engine);
    engine.rows = [HOURLY];
    engine.answers[method] = () => Promise.reject(new RequestError('notFound', GONE));
    if (method === 'schedules.run') await page.press('Run now: What is due today?');
    else for (let i = 0; i < 2; i++) await page.press('Remove: What is due today?');
    expect(rowsShown()).toHaveLength(1);
    expect(page.text()).toContain(GONE);
    expect(page.focused()).toBe('Run now');
  });
});

describe('Add a question', () => {
  const fill = async (when: string, question: string) => {
    await page.press('Add a question');
    await type('When', when);
    await type('Question', question);
  };

  it('opens on When, with the times there are under it', async () => {
    await open(fakeEngine([]));
    await page.press('Add a question');
    expect(page.focused()).toBe('When');
    expect(saidBeside('When')).toContain('hourly · daily 8:00');
    // In quotes it would be typed with them.
    expect(saidBeside('Question')).toContain('the word today ');
    expect(saidBeside('Question')).not.toMatch(/["“”]/);
  });

  it('adds it, shows its row, and says once what to do now', async () => {
    const engine = fakeEngine([WEEKDAYS]);
    await open(engine);
    await fill('hourly', 'News?');
    await page.submit();
    expect(engine.of('schedules.add')).toEqual([{ when: 'hourly', question: 'News?' }]);
    expect(rowsShown()).toHaveLength(2);
    expect(page.controls('When')).toHaveLength(0);
    expect(page.focused()).toBe('Add a question');
    expect(page.text().split('macOS may ask')).toHaveLength(2);
    await page.press('Add a question');
    expect(page.text()).not.toContain('macOS may ask');
  });

  it('adds one however often Add is pressed before the answer', async () => {
    const engine = fakeEngine([]);
    let answer = (_: unknown) => {};
    engine.answers['schedules.add'] = () => new Promise((resolve) => (answer = resolve));
    await open(engine);
    await fill('hourly', 'News?');
    await page.submit();
    await page.submit();
    await page.submit();
    expect(engine.of('schedules.add')).toHaveLength(1);
    await act(async () => answer({ note: ADDED }));
    expect(engine.of('schedules.add')).toHaveLength(1);
  });

  it('leaves a form that was opened since alone when the answer to the one before it comes', async () => {
    const engine = fakeEngine([]);
    let answer = (_: unknown) => {};
    engine.answers['schedules.add'] = () => new Promise((resolve) => (answer = resolve));
    await open(engine);
    await fill('hourly', 'News?');
    await page.submit();
    await page.press('Cancel');
    await fill('daily 8:00', 'What is due?');
    await act(async () => answer({ note: ADDED }));
    expect(page.controls('Question')[0].value).toBe('What is due?');
    expect(page.text()).toContain(ADDED);
  });

  it('says beside each field what can’t be read, keeps what was typed, and takes it back as it is changed', async () => {
    const engine = fakeEngine([]);
    engine.answers['schedules.add'] = () => ({
      refused: { when: '"8am" is not a time quail knows.', question: 'Say what to ask.' },
    });
    await open(engine);
    await fill('8am', ' ');
    await page.submit();
    expect(saidBeside('When')).toContain('"8am" is not a time quail knows.');
    expect(saidBeside('Question')).toContain('Say what to ask.');
    expect(page.controls('When')[0].value).toBe('8am');
    expect(page.focused()).toBe('When');
    await type('When', '8:00');
    expect(saidBeside('When')).not.toContain('is not a time');
    expect(saidBeside('Question')).toContain('Say what to ask.');
  });

  it('sends nothing that is too long, and says so beside the field', async () => {
    const engine = fakeEngine([]);
    await open(engine);
    await fill('hourly', 'x'.repeat(4001));
    await page.submit();
    expect(engine.of('schedules.add')).toEqual([]);
    expect(saidBeside('Question')).toContain('at most 4,000 characters');
    expect(page.focused()).toBe('Question');
  });

  it('keeps the form and what is in it when the engine could not add it', async () => {
    const engine = fakeEngine([]);
    engine.answers['schedules.add'] = () =>
      Promise.reject(new RequestError('unavailable', 'The question was not added. macOS would not take the schedule.'));
    await open(engine);
    await fill('hourly', 'News?');
    await page.submit();
    expect(page.text()).toContain('The question was not added. macOS would not take the schedule.');
    expect(page.controls('Question')[0].value).toBe('News?');
  });

  it('closes with Escape, and the button that opened it has the focus again', async () => {
    const engine = fakeEngine([]);
    await open(engine);
    await fill('hourly', 'News?');
    await page.key('Escape');
    expect(page.controls('When')).toHaveLength(0);
    expect(page.focused()).toBe('Add a question');
    expect(engine.of('schedules.add')).toEqual([]);
  });
});
