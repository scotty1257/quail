import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppLine } from '../src/apple';
import type { Label } from '../src/autonomy/label';
import { type Config, DEFAULTS } from '../src/config';

const sources = vi.hoisted(() => ({
  events: vi.fn<() => Promise<AppLine[]>>(),
  reminders: vi.fn<() => Promise<AppLine[]>>(),
  imperial: false,
}));
vi.mock('../src/apple', async (original) => ({
  ...(await original<typeof import('../src/apple')>()),
  todaysEvents: sources.events,
  listReminders: sources.reminders,
}));
vi.mock('../src/tools/location/units', async (original) => ({
  ...(await original<typeof import('../src/tools/location/units')>()),
  imperial: () => sources.imperial,
}));

const realPlatform = process.platform;

/** Calendar and Reminders are read only on macOS, and CI runs on Linux, so each case pins the platform it means. */
function pretendPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

/** The conversation a briefing is for, as far as the briefing looks at it. */
type Asks = { model: string; labels: { note(label: Label): void } };

async function prompt(location = '', over: Partial<Config> = {}, asks?: Asks) {
  vi.stubEnv('QUAIL_DB', join(mkdtempSync(join(tmpdir(), 'today-')), 't.db'));
  vi.resetModules();
  const store = await import('../src/store/db');
  store.addTodo('renew passport', '2026-12-01');
  const { briefingPrompt } = await import('../src/today');
  const { DEFAULTS } = await import('../src/config');
  return briefingPrompt({ ...DEFAULTS, location, ...over }, asks as never);
}

/** wttr.in's reply, with the chance of rain in each part of the day. */
const wttr = (rain: (string | undefined)[]) => ({
  current_condition: [
    { temp_C: '5', temp_F: '41', FeelsLikeC: '2', FeelsLikeF: '36', weatherDesc: [{ value: 'Clear' }] },
  ],
  weather: [
    {
      mintempC: '0',
      mintempF: '32',
      maxtempC: '7',
      maxtempF: '45',
      hourly: rain.map((chanceofrain) => ({ chanceofrain })),
    },
  ],
});

/** What the owner or anybody else wrote in one of the two apps. What quail wrote there is in sharing.test.ts. */
const CALENDAR: Label = { writers: ['unknown'], holds: { calendar: [] } };
const anybodys = (line: string): AppLine => ({ line, label: CALENDAR });

const osascriptError = (stderr: string) => Object.assign(new Error('Command failed: osascript -e …'), { stderr });

beforeEach(() => {
  vi.clearAllMocks();
  sources.events.mockResolvedValue([anybodys('9:00 AM to 9:15 AM: Standup'), anybodys('2:00 PM to 3:00 PM: Dentist')]);
  sources.reminders.mockResolvedValue([anybodys('Call mom, Thursday 19 November 2026, 17:00')]);
  sources.imperial = false;
  vi.stubGlobal('fetch', async () => Response.json(wttr(['10', '40'])));
});
afterEach(() => {
  pretendPlatform(realPlatform);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('today briefing', () => {
  it('gathers calendar, reminders and todos into the prompt on macOS', async () => {
    pretendPlatform('darwin');
    const p = await prompt();
    expect(p).toContain('Dentist');
    expect(p).toContain('Call mom');
    expect(p).toContain('renew passport (due 2026-12-01)');
    expect(p).toContain("Don't invent events");
  });

  it('leaves out the calendar and reminders elsewhere but keeps the todos', async () => {
    pretendPlatform('linux');
    const p = await prompt();
    expect(p).not.toMatch(/Dentist|Call mom|Calendar|Reminders/);
    expect(p).toContain('renew passport (due 2026-12-01)');
  });
});

describe('a calendar that the owner keeps on this Mac', () => {
  const kept = { share: { calendar: false, mail: false, toolPictures: false } };
  const NOT_CHECKED = 'Calendar and Apple Reminders: not checked. They are kept on this Mac, as set under Sharing.';
  const asking = (model: string) => ({ model, labels: { note: vi.fn<(label: Label) => void>() } });
  beforeEach(() => pretendPlatform('darwin'));

  it('is in no briefing for a hosted model, which says so and is not held to it', async () => {
    const asks = asking('openrouter/some/model');
    const p = await prompt('', kept, asks);
    expect(p).toContain(NOT_CHECKED);
    expect(p).not.toMatch(/Dentist|Call mom/);
    expect(p).toContain('renew passport');
    expect(asks.labels.note).not.toHaveBeenCalled();
    expect(sources.events).not.toHaveBeenCalled();
  });

  it('is in one for a model on this Mac, whose conversation then holds it', async () => {
    const asks = asking('local/magpie');
    const p = await prompt('', kept, asks);
    expect(p).toContain('Dentist');
    expect(p).toContain('Call mom');
    expect(asks.labels.note).toHaveBeenCalledWith(CALENDAR);
  });

  it('stays out when nobody says which conversation it is for', async () => {
    expect(await prompt('', kept)).toContain(NOT_CHECKED);
  });

  // As after a look at Reminders or Calendar: the conversation then asks before anything can leave it.
  it.each([true, false])('is there for any model while it is shared, and noted (the assistant on: %s)', async (on) => {
    const asks = asking('openrouter/some/model');
    expect(await prompt('', { assistant: { ...DEFAULTS.assistant, on } }, asks)).toContain('Dentist');
    for (const noted of asks.labels.note.mock.calls) expect(noted).toEqual([CALENDAR]);
    expect(asks.labels.note).toHaveBeenCalled();
  });
});

/** A source that failed was left out, so the briefing could not say it had not looked (#377). */
describe('a source of the briefing that cannot be read', () => {
  it('names the calendar and the reminders, with what to do about it', async () => {
    pretendPlatform('darwin');
    sources.events.mockRejectedValue(osascriptError('execution error: Not authorized to send Apple events. (-1743)'));
    sources.reminders.mockRejectedValue(osascriptError('execution error: Reminders got an error: -1712'));
    const p = await prompt();
    expect(p).toMatch(/Calendar today: not checked\. macOS blocked access to Calendar\..*System Settings/);
    expect(p).toMatch(/Apple Reminders \(open\): not checked\. Reminders didn't answer in time/);
    expect(p).toContain('If something was not checked, say so and why.');
    expect(p).not.toContain('nothing scheduled');
  });

  it('goes on without a calendar that takes too long, and says so', async () => {
    pretendPlatform('darwin');
    sources.events.mockRejectedValue(Object.assign(new Error('Command failed: osascript'), { killed: true }));
    const p = await prompt();
    expect(p).toMatch(/Calendar today: not checked\. Calendar didn't answer in time/);
    expect(p).toContain('Call mom');
  });

  it.each([
    ['an error status', async () => new Response('', { status: 503 })],
    ['a page that is not the forecast', async () => new Response('Unknown location')],
    [
      'no network',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
  ])('names the weather after %s', async (_, reply) => {
    pretendPlatform('linux');
    vi.stubGlobal('fetch', reply);
    expect(await prompt('Boston, MA')).toContain('Weather in Boston, MA: not checked. The weather lookup failed.');
  });

  it('still says an empty calendar and an empty reminders list are empty', async () => {
    pretendPlatform('darwin');
    sources.events.mockResolvedValue([]);
    sources.reminders.mockResolvedValue([]);
    const p = await prompt();
    expect(p).toContain('Calendar today:\n- nothing scheduled');
    expect(p).toContain('Apple Reminders (open):\n- none');
  });
});

describe("the briefing's weather", () => {
  it.each([
    [false, 'Clear, 5°C (feels 2°C); today 0–7°C, up to 40% chance of rain'],
    [true, 'Clear, 41°F (feels 36°F); today 32–45°F, up to 40% chance of rain'],
  ])("is in the weather tool's units (US units: %s)", async (imperial, line) => {
    sources.imperial = imperial;
    expect(await prompt('Boston, MA')).toContain(`Weather in Boston, MA: ${line}\n`);
  });

  it('leaves out a chance of rain the forecast does not give', async () => {
    vi.stubGlobal('fetch', async () => Response.json(wttr([undefined, ''])));
    expect(await prompt('Boston, MA')).toContain('today 0–7°C\n');
  });
});
