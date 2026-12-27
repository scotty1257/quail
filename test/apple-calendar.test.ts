import type * as ChildProcess from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVENTS_SHOWN, remindersTool, todaysEvents } from '../src/apple';
import { resolveToolName } from '../src/llm/toolnames';
import { macNotesTool } from '../src/tools/personal';
import { parseArgs, type ToolResult, toOllamaTool } from '../src/tools/registry';
import { toolCtx } from './helpers';

/** The time limit of each osascript that ran, and a shorter one to run them with, so that no test waits a minute. */
const limits = vi.hoisted(() => ({ asked: [] as (number | undefined)[], instead: undefined as number | undefined }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof ChildProcess>();
  const execFile = (...args: Parameters<typeof real.execFile>) => real.execFile(...args);
  const run = promisify(real.execFile);
  const limited = (file: string, args: string[], options: { timeout?: number }) => {
    limits.asked.push(options.timeout);
    return run(file, args, { ...options, timeout: limits.instead ?? options.timeout });
  };
  return { ...real, execFile: Object.assign(execFile, { [promisify.custom]: limited }) };
});

const dir = mkdtempSync(join(tmpdir(), 'quail-apple-calendar-'));
// A fake osascript, the only one on PATH: it saves its script and its arguments, a line each, and prints
// $FAKE_CALENDAR, or fails with $FAKE_STDERR when that is set.
const script = join(dir, 'script');
const sent = join(dir, 'sent');
writeFileSync(
  join(dir, 'osascript'),
  [
    '#!/bin/sh',
    'if [ -n "$FAKE_STDERR" ]; then echo "$FAKE_STDERR" >&2; exit 1; fi',
    `printf %s "$2" > "${script}"`,
    'if [ -n "$FAKE_HANG" ]; then exec sleep 30; fi',
    'shift 2',
    `for arg; do echo "$arg"; done > "${sent}"`,
    'printf %s "$FAKE_CALENDAR"',
  ].join('\n'),
);
chmodSync(join(dir, 'osascript'), 0o755);

const realPlatform = process.platform;
const pretendPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });

const ctx = toolCtx(dir);
const run = async (args: object) => (await remindersTool.run(args as never, ctx as never)) as ToolResult;
const plain = (text: string | undefined) => (text ?? '').replace(/\u202f/g, ' ');
const sentArgs = () => readFileSync(sent, 'utf8').trimEnd().split('\n');

/** A moment as the script writes it: year, month, day and seconds since midnight. */
const stamp = (d: Date) =>
  [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours() * 3600 + d.getMinutes() * 60].join(',');

interface Saved {
  start: Date;
  end: Date;
  title: string;
  place?: string;
  rule?: string;
  excluded?: Date[];
  allDay?: boolean;
}

/** What the script prints for these events. */
const printed = (events: Saved[]) =>
  events
    .map(({ start, end, title, place = '', rule = '', excluded = [], allDay = false }, i) =>
      [
        '1',
        `uid-${i}`,
        allDay ? '1' : '0',
        stamp(start),
        stamp(end),
        rule,
        excluded.map(stamp).join(' '),
        title,
        place,
      ].join('\u001f'),
    )
    .join('\u001e');

const calendarHas = (...events: Saved[]) => vi.stubEnv('FAKE_CALENDAR', printed(events));

// Also here, not only before each test: the dates below are made while the file loads.
vi.stubEnv('TZ', 'America/New_York');
const standup: Saved = {
  title: 'Standup',
  place: 'Room 4\nBoston',
  start: new Date(2026, 8, 3, 9),
  end: new Date(2026, 8, 3, 9, 30),
  rule: 'FREQ=WEEKLY;INTERVAL=1',
};
const dentist: Saved = { title: 'Dentist', start: new Date(2026, 11, 24, 15), end: new Date(2026, 11, 24, 16) };

beforeEach(() => {
  pretendPlatform('darwin');
  vi.stubEnv('PATH', `${dir}:/bin`);
  vi.stubEnv('QUAIL_OSASCRIPT_BIN', join(dir, 'osascript'));
  vi.stubEnv('TZ', 'America/New_York');
  vi.stubEnv('FAKE_STDERR', '');
  vi.stubEnv('FAKE_CALENDAR', '');
  vi.stubEnv('FAKE_HANG', '');
  Object.assign(limits, { asked: [], instead: undefined });
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 24, 11, 29, 40) }); // a Thursday
  for (const file of [script, sent]) rmSync(file, { force: true });
});
afterEach(() => {
  pretendPlatform(realPlatform);
  vi.useRealTimers();
});
afterAll(() => vi.unstubAllEnvs());

describe('the Calendar events in chat', () => {
  it('are those of today when no day is given, with the ones that repeat', async () => {
    calendarHas(dentist, standup);
    const { output, summary, isError } = await run({ action: 'events' });
    expect(isError).toBeFalsy();
    expect(plain(output)).toBe(
      [
        'Events on Thu, Dec 24, 2026:',
        'Thu, Dec 24, 9:00 AM to 9:30 AM: Standup (Room 4 Boston)',
        'Thu, Dec 24, 3:00 PM to 4:00 PM: Dentist',
      ].join('\n'),
    );
    expect(summary).toBe('2 events');
  });

  it('are those of the days asked for, from the day in when', async () => {
    calendarHas(dentist, standup);
    for (const when of ['2026-12-30', ' 2026-12-30 14:00 ']) {
      const { output } = await run({ action: 'events', when, days: 3 });
      expect(plain(output)).toBe(
        'Events from Wed, Dec 30, 2026 to Fri, Jan 1, 2027:\nThu, Dec 31, 9:00 AM to 9:30 AM: Standup (Room 4 Boston)',
      );
    }
    // A week more on either side is read, for an occurrence that was moved in or out of these days.
    expect(sentArgs()).toEqual(['2026,12,23,0', '2027,1,9,0']);
    // AppleScript has a repeating event on its first date alone, so those are asked for whatever their date.
    expect(readFileSync(script, 'utf8')).toMatch(/whose \(start date < .*\) or recurrence contains "FREQ="/);
  });

  it('says there are none, and for which day', async () => {
    const { output, summary } = await run({ action: 'events', when: '2026-12-25' });
    expect(output).toBe('No events found on Fri, Dec 25, 2026.');
    expect(summary).toBe('0 events');
  });

  it('reads a blank when as today', async () => {
    expect((await run({ action: 'events', when: ' ' })).output).toBe('No events found on Thu, Dec 24, 2026.');
  });

  it('refuses a day it cannot read, and does not ask Calendar', async () => {
    expect(await run({ action: 'events', when: 'Thursday' })).toMatchObject({
      isError: true,
      output: expect.stringMatching(/Couldn't parse "Thursday"\. Use YYYY-MM-DD/),
    });
    expect((await run({ action: 'events', when: '2026-02-30' })).output).toMatch(/doesn't exist on the calendar/);
    expect(existsSync(sent)).toBe(false);
  });

  it('says how many it left out, and how to see them', async () => {
    const event = (i: number): Saved => ({ ...dentist, title: `Call ${i}`, start: new Date(2026, 11, 24, 8, i % 60) });
    calendarHas(...Array.from({ length: EVENTS_SHOWN + 7 }, (_, i) => event(i)));
    const { output, summary } = await run({ action: 'events' });
    const lines = output.split('\n');
    expect(lines).toHaveLength(EVENTS_SHOWN + 2);
    expect(lines.at(-1)).toBe('… and 7 more events. Give a later when, or fewer days, to see them.');
    expect(summary).toBe(`${EVENTS_SHOWN + 7} events`);
  });

  it('names an event whose rule it cannot read', async () => {
    const odd: Saved = { ...standup, title: 'Board', rule: 'FREQ=YEARLY;BYWEEKNO=20' };
    calendarHas(odd);
    const { output } = await run({ action: 'events' });
    expect(output).toBe(
      [
        'No events found on Thu, Dec 24, 2026.',
        '"Board" repeats by a rule quail can\'t read, so its dates couldn\'t be worked out. The Calendar app shows them.',
      ].join('\n'),
    );
  });

  it('are read without asking the owner; adding one asks', () => {
    const risk = (args: object) => (remindersTool.risk as (args: object, ctx: unknown) => string)(args, ctx);
    expect(risk({ action: 'events' })).toBe('safe');
    expect(risk({ action: 'list' })).toBe('safe');
    expect(risk({ action: 'add_event', title: 'x', when: '2027-01-01' })).toBe('write');
    expect(risk({ action: 'add', title: 'x' })).toBe('write');
  });

  // calendar {action: "list"} would answer with the open reminders.
  it('are not what a call to a calendar tool gets, whose actions quail cannot know', () => {
    expect(resolveToolName('calendar', new Set(['reminders']))).toEqual({ name: 'calendar' });
  });

  it('takes 1 to 31 days, and 0 as not given', () => {
    const args = (days: unknown) => parseArgs(remindersTool, { action: 'events', days });
    expect(args(31)).toMatchObject({ ok: true, args: { days: 31 } });
    expect(args('7')).toMatchObject({ ok: true, args: { days: 7 } });
    expect(args(0)).toMatchObject({ ok: true, args: { action: 'events' } });
    expect(args(32)).toMatchObject({ ok: false });
  });

  it('says how many events it could not read', async () => {
    const broken = ['1\u001fuid\u001f0\u001fsoon', printed([dentist]).replace('Dentist', 'Den\u001ftist'), 'x'];
    for (const [count, what] of [
      [1, '1 event'],
      [3, '3 events'],
    ] as const) {
      vi.stubEnv('FAKE_CALENDAR', [printed([dentist]), ...broken.slice(0, count)].join('\u001e'));
      expect(plain((await run({ action: 'events' })).output)).toBe(
        [
          'Events on Thu, Dec 24, 2026:',
          'Thu, Dec 24, 3:00 PM to 4:00 PM: Dentist',
          `${what} couldn't be read and may be missing here. The Calendar app shows every event.`,
        ].join('\n'),
      );
    }
  });

  it('has a minute to answer, and says so when that has passed', async () => {
    await run({ action: 'events' });
    expect(limits.asked).toEqual([60_000]);
    vi.stubEnv('FAKE_HANG', '1');
    limits.instead = 50;
    expect(await run({ action: 'events' })).toEqual({
      output: "Calendar didn't answer in time. Ask the user to check the Calendar app before trying again.",
      isError: true,
    });
  });

  it('stops with the turn, and is not an error of Calendar then', async () => {
    vi.stubEnv('FAKE_HANG', '1');
    const stop = new AbortController();
    const answer = remindersTool.run({ action: 'events' } as never, { ...ctx, signal: stop.signal } as never);
    stop.abort();
    await expect(answer).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('names the two settings when macOS blocks Calendar', async () => {
    vi.stubEnv('FAKE_STDERR', '0:1: execution error: Calendar got an error: AppleEvent handler failed. (-1743)');
    const { output, isError } = await run({ action: 'events' });
    expect(isError).toBe(true);
    expect(output).toMatch(/macOS blocked access to Calendar\..*Privacy & Security → Automation, and under Calendars/);
  });

  it('are only there on a Mac', async () => {
    pretendPlatform('linux');
    expect(await run({ action: 'events' })).toEqual({
      output: 'Reminders and Calendar are only available on macOS.',
      isError: true,
    });
    expect(existsSync(sent)).toBe(false);
  });
});

/** AppleScript gives a repeating event on its first date alone, so a weekly meeting was missing from the briefing. */
describe("today's events, for the briefing", () => {
  it('have the ones that repeat, in order', async () => {
    calendarHas(dentist, standup, { ...dentist, title: 'Tomorrow', start: new Date(2026, 11, 25, 9) });
    expect((await todaysEvents()).map(plain)).toEqual([
      'Thu, Dec 24, 9:00 AM to 9:30 AM: Standup (Room 4 Boston)',
      'Thu, Dec 24, 3:00 PM to 4:00 PM: Dentist',
    ]);
  });

  it('has 12 seconds, so that a big calendar does not hold up the rest', async () => {
    await todaysEvents();
    expect(limits.asked).toEqual([12_000]);
    vi.stubEnv('FAKE_HANG', '1');
    limits.instead = 50;
    await expect(todaysEvents()).rejects.toMatchObject({ killed: true });
  });

  it('say which event could not be worked out', async () => {
    calendarHas({ ...standup, title: 'Board', rule: 'FREQ=SOMETIMES' });
    expect(await todaysEvents()).toEqual([expect.stringMatching(/^"Board" repeats by a rule quail can't read/)]);
  });
});

describe('adding a Calendar event', () => {
  const add = (args: object) => run({ action: 'add_event', title: 'Dentist', ...args });

  it('sends the times and the title as arguments, and never as script', async () => {
    vi.stubEnv('FAKE_CALENDAR', 'Home\n');
    const title = '-e "x" & (do shell script "open -a Calculator")';
    const { output, summary, isError } = await add({ title, when: '2026-12-31 15:00', minutes: 90 });
    expect(isError).toBeFalsy();
    expect(plain(output)).toBe(`Added to the calendar "Home": ${title}, Thu, Dec 31, 2026, 3:00 PM to 4:30 PM.`);
    expect(plain(summary)).toBe('added to Home');
    // The dates come first: osascript would read a title that starts with a dash as an option of its own.
    expect(sentArgs()).toEqual(['2026,12,31,54000', '2026,12,31,59400', 'timed', title]);
    expect(readFileSync(script, 'utf8')).not.toContain('Calculator');
  });

  it('lasts an hour unless it says how long, also past midnight', async () => {
    await add({ when: '2026-12-31 23:30' });
    expect(sentArgs().slice(0, 2)).toEqual(['2026,12,31,84600', '2027,1,1,1800']);
  });

  // Calendar takes the next midnight for the end of a second day.
  it('is all day for a date alone, up to the last second of that day', async () => {
    vi.stubEnv('FAKE_CALENDAR', 'Home');
    const { output } = await add({ when: '2026-12-31', minutes: 60 });
    expect(output).toBe('Added to the calendar "Home": Dentist, Thu, Dec 31, 2026, all day.');
    expect(sentArgs()).toEqual(['2026,12,31,0', '2026,12,31,86399', 'all day', 'Dentist']);
  });

  it.each<[string, object, RegExp]>([
    [
      'a time that has passed',
      { when: '2026-12-24 11:28' },
      /11:28 AM has passed, so no event was added\. It is now Thu/,
    ],
    ['a day that has passed', { when: '2026-12-23' }, /^Wed, Dec 23, 2026 has passed, so no event was added\./],
    ['no time', {}, /^when is required/],
    ['a blank time', { when: ' ' }, /^when is required/],
    ['a time it cannot read', { when: '2026-12-31 3pm' }, /24-hour local time/],
    ['a blank title', { title: ' \u200b', when: '2026-12-31' }, /^title is required: a blank event is not saved\./],
  ])('is refused with %s, before the owner is asked', async (_, args, reason) => {
    const { output, isError } = await add(args);
    expect(isError).toBe(true);
    expect(plain(output)).toMatch(reason);
    expect(existsSync(sent)).toBe(false);
    const call = { action: 'add_event', title: 'Dentist', ...args };
    expect(await remindersTool.refusal?.(call as never, ctx as never)).toMatchObject({ output, isError: true });
  });

  it('can be for today, all day or later on, and is not refused then', async () => {
    for (const when of ['2026-12-24', '2026-12-24 11:29', '2026-12-24 18:00']) {
      expect(await remindersTool.refusal?.({ action: 'add_event', title: 'x', when } as never, ctx as never)).toBe(
        undefined,
      );
      expect((await add({ when })).isError).toBeFalsy();
    }
  });

  it('shows the owner the whole event before it asks', async () => {
    const preview = async (args: object) => plain(await remindersTool.preview?.(args as never, ctx as never));
    expect(await preview({ action: 'add_event', title: 'Dentist', when: '2026-12-31 15:00' })).toBe(
      'Dentist\nThu, Dec 31, 2026, 3:00 PM to 4:00 PM, in the Calendar app',
    );
    expect(await preview({ action: 'add', title: 'Call mum' })).toBe('');
    expect(remindersTool.label?.({ action: 'add_event', title: 'Dentist', when: '2026-12-31' } as never)).toBe(
      'event Dentist @ 2026-12-31',
    );
  });

  it('keeps the title on one line, so that it cannot pass for the time in what the owner is asked', async () => {
    const call = { action: 'add_event', title: ' Dentist\nFri, Jan 1, 2027, all day\u202e ', when: '2026-12-31 15:00' };
    const preview = plain(await remindersTool.preview?.(call as never, ctx as never));
    expect(preview).toBe(
      'Dentist Fri, Jan 1, 2027, all day\nThu, Dec 31, 2026, 3:00 PM to 4:00 PM, in the Calendar app',
    );
    await run(call);
    expect(sentArgs().slice(3)).toEqual(['Dentist Fri, Jan 1, 2027, all day']);
  });

  it('says what Calendar answered when there is no calendar to add it to', async () => {
    vi.stubEnv('FAKE_STDERR', '9:1: execution error: The Calendar app has no calendar that can be changed. (-2700)');
    expect(await add({ when: '2026-12-31' })).toMatchObject({
      isError: true,
      output: 'Calendar error: The Calendar app has no calendar that can be changed. (-2700)',
    });
  });
});

/** An app that was stopped while it added something may have added it, and a second try would make two. */
describe('adding something that the app did not answer to in time', () => {
  const addNote = () => macNotesTool.run({ action: 'add', text: 'milk' } as never, ctx as never);
  it.each<[string, string, () => unknown]>([
    ['event', 'Calendar', () => run({ action: 'add_event', title: 'Dentist', when: '2026-12-31 15:00' })],
    ['reminder', 'Reminders', () => run({ action: 'add', title: 'Call mum' })],
    ['note', 'Notes', addNote],
  ])('says that the %s may be there', async (what, app, add) => {
    const output = `${app} didn't answer in time, so the ${what} may have been added all the same. Ask the user to look in the ${app} app before adding it again.`;
    vi.stubEnv('FAKE_HANG', '1');
    limits.instead = 50;
    expect(await add()).toEqual({ output, isError: true });
    vi.stubEnv('FAKE_STDERR', `9:1: execution error: ${app} got an error: AppleEvent timed out. (-1712)`);
    expect(await add()).toEqual({ output, isError: true });
  });
});

describe('a when without a time', () => {
  it('is what the model is told it is: 9:00 for a reminder, the whole day for events', async () => {
    expect(JSON.stringify(toOllamaTool(remindersTool))).toContain(
      'YYYY-MM-DD HH:MM, local time. A date alone is 9:00 for add, and the whole day for events and add_event',
    );
    await run({ action: 'add', title: 'Call mum', when: '2026-12-31' });
    expect(readFileSync(script, 'utf8')).toContain(`set time of d to ${9 * 3600}`);
    await run({ action: 'add_event', title: 'Trip', when: '2026-12-31' });
    expect(sentArgs()[2]).toBe('all day');
  });
});
