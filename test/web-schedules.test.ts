import { describe, expect, it } from 'vitest';
import type { ScheduleRow } from '../src/engine/protocol/results';
import { SCHEDULE_LIMITS } from '../src/engine/protocol/version';
import { WHEN_EXAMPLES } from '../src/schedule/when';
import { runOf, STARTS_WITHIN_MS, statusText, timingText, tooLongFor } from '../web/src/schedules';

/* What the Scheduled questions section of the app's settings page says of a row, and when it reads the list again. */

const row = (over: Partial<ScheduleRow> = {}): ScheduleRow => ({
  id: 1,
  timing: 'weekdays 8:00',
  prompt: 'What is due?',
  next: 'next Mon 28 Dec, 08:00',
  last: 'answered Fri 25 Dec, 08:01',
  wrong: false,
  started: 1_000,
  ...over,
});

describe('when a question runs', () => {
  it.each([
    ['hourly', 'Every hour'],
    ['daily 8:00', 'Daily at 8:00'],
    ['weekdays 8:00', 'Weekdays at 8:00'],
    ['weekends 9:30', 'Weekends at 9:30'],
    ['mon 7:05', 'Mon at 7:05'],
    ['mon,thu 18:00', 'Mon and Thu at 18:00'],
    ['sun,mon,sat 18:00', 'Sun, Mon and Sat at 18:00'],
  ])('says %s in words', (timing, words) => {
    expect(timingText(timing)).toBe(words);
  });

  it('has words for every form there is, and leaves one it does not know as it is', () => {
    for (const example of WHEN_EXAMPLES) expect(timingText(example)).toMatch(/^[A-Z][^,]*( at \d+:\d\d)?$/);
    expect(timingText('at noon, mostly')).toBe('at noon, mostly');
  });
});

describe('the line under a question', () => {
  it('says when it runs, its next run and how the last one went', () => {
    expect(statusText(row())).toBe('Weekdays at 8:00 · next Mon 28 Dec, 08:00 · answered Fri 25 Dec, 08:01');
  });

  it('says that a run is starting until the engine says it runs', () => {
    expect(statusText(row(), 'starting')).toBe('Weekdays at 8:00 · next Mon 28 Dec, 08:00 · starting…');
    const running = row({ running: true, last: 'running since Sun 27 Dec, 10:00' });
    expect(statusText(running, 'running')).toBe(
      'Weekdays at 8:00 · next Mon 28 Dec, 08:00 · running since Sun 27 Dec, 10:00',
    );
  });
});

describe('a run started from the page', () => {
  const pressed = { started: 1_000, at: 50_000 };
  const soon = 50_000 + STARTS_WITHIN_MS - 1;

  it('is starting until the list has a newer run than the one before the press', () => {
    expect(runOf(row(), pressed, soon)).toBe('starting');
    expect(runOf(row({ started: 51_000, running: true }), pressed, soon)).toBe('running');
    expect(runOf(row({ started: 51_000 }), pressed, soon)).toBeUndefined();
  });

  it('is starting while the row on the page is older than the run before the press', () => {
    // The question ran at its own time since the list was read: the engine says when, and the row will.
    const since = { started: 5_000, at: 50_000 };
    expect(runOf(row({ started: 1_000 }), since, soon)).toBe('starting');
    expect(runOf(row({ started: 5_000 }), since, soon)).toBe('starting');
    expect(runOf(row({ started: 51_000 }), since, soon)).toBeUndefined();
  });

  it('is starting for a question that never ran, too', () => {
    const never = row({ started: undefined, last: 'not run yet' });
    expect(runOf(never, { at: 50_000 }, soon)).toBe('starting');
    expect(runOf({ ...never, started: 51_000 }, { at: 50_000 }, soon)).toBeUndefined();
  });

  it('is not waited for longer than a minute', () => {
    expect(runOf(row(), pressed, 50_000 + STARTS_WITHIN_MS)).toBe('notStarted');
  });

  it('is there without a press as well: macOS starts one at its time', () => {
    expect(runOf(row({ running: true }), undefined, 0)).toBe('running');
    expect(runOf(row(), undefined, 0)).toBeUndefined();
  });
});

describe('a text that is too long for the engine', () => {
  it('is said beside its field, and not sent', () => {
    const { whenChars, questionChars } = SCHEDULE_LIMITS;
    const fits = { when: 'x'.repeat(whenChars), question: 'x'.repeat(questionChars) };
    expect(tooLongFor(fits)).toBeUndefined();
    expect(tooLongFor({ ...fits, when: `${fits.when}x` })).toEqual({
      when: 'A time can be at most 100 characters. Shorten it and try again.',
    });
    expect(tooLongFor({ when: `${fits.when}x`, question: `${fits.question}x` })).toEqual({
      when: expect.stringContaining('100 characters'),
      question: 'A question can be at most 4,000 characters. Shorten it and try again.',
    });
  });
});
