# Hourly weather tiles implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A question about part of a day shows the weather card with a tile an hour.

**Architecture:** The model names the period in a new optional `part` on the `weather` tool. The tool fetches the hours, picks the ones to show once (`buildWeatherHours`), and uses them for both the model's text and a new optional `hours` on `WeatherDisplay`. The page and the terminal each draw `hours` from their own pure `weatherCard`.

**Tech stack:** TypeScript, zod, Open-Meteo, React (`web/`), Ink (`src/ui`), vitest.

**Spec:** docs/superpowers/specs/2026-12-25-hourly-weather-tiles-design.md

## Global constraints

- Morning is hours 6–11, afternoon 12–17, evening and night 18–23, rest 0–23 (24-hour, the place's own time).
- A chance of rain or snow is drawn only from 20%.
- A forecast is stale after `STALE_MS` (one hour), which both `weatherCard`s already have.
- Without `part`, the Open-Meteo request, the model's text and both cards are exactly as before.
- `readWeatherDisplay` and the zod schema fail closed and are held to the same cases.
- Follow CLAUDE.md. Implementers leave CHANGELOG.md, README.md and PLAN.md to the lead.

## Review focus

1. The period is already over ("this morning" at 3 PM): the whole period is shown, not an empty card (task 1).
2. A place in another time zone: "now" is that place's hour and date, not this machine's (task 1).
3. An hour with no chance of rain from Open-Meteo (`null`): no chance shown, never "0%" or "null%" (task 1).
4. A card reopened the next day: the heading names the date, not "This morning" (tasks 2 and 3).
5. A phone or a narrow terminal with 16 or more tiles: they wrap, and nothing overflows (tasks 2 and 3).

---

### Task 1: the tool fetches the hours and the card carries them

**Files:**
- Modify: `src/interaction/weather.ts`, `src/tools/location/weather.ts`, `src/engine/protocol/events.ts`, `src/engine/protocol/version.ts` (minor 26)
- Test: `test/weather-display.test.ts`, `test/weather-session.test.ts`, `test/null-args.test.ts`, new `test/weather-hours.test.ts`

**Produces, all from `src/interaction/weather.ts`:**

```ts
export const WEATHER_PARTS = ['rest', 'morning', 'afternoon', 'evening', 'night'] as const;
export type WeatherPart = (typeof WEATHER_PARTS)[number];
export const WEATHER_MAX_HOURS = 24;
export interface WeatherHour { hour: number; temp: number; code: number; rain?: number; day: boolean }
export interface WeatherHours { date: string; part: WeatherPart; list: WeatherHour[] }
// WeatherDisplay gains `hours?: WeatherHours`; WeatherReply gains `hourly?`; WeatherInput gains `hours?: WeatherHours`

/** The first hour shown and the hour after the last. `nowHour` is given only when the period is today's. */
export function partHours(part: WeatherPart, nowHour?: number): { from: number; to: number };
/** The hours of one part of one day, rounded, or undefined when the hourly block is missing or broken. */
export function buildWeatherHours(
  hourly: WeatherReply['hourly'],
  want: { date: string; part: WeatherPart; nowHour?: number },
): WeatherHours | undefined;
/** The words over the tiles. `day` is the date as the client writes it. */
export function partHeading(part: WeatherPart, today: boolean, day: string): string;
```

- [ ] **Step 1: failing tests for the pure functions** in `test/weather-hours.test.ts`:
  - `partHours('morning')` is `{ from: 6, to: 12 }`; `('morning', 9)` is `{ from: 9, to: 12 }`; `('morning', 15)` is `{ from: 6, to: 12 }`; `('morning', 3)` is `{ from: 6, to: 12 }`; `('rest', 23)` is `{ from: 23, to: 24 }`; `('rest')` is `{ from: 0, to: 24 }`; evening and night are both `{ from: 18, to: 24 }`.
  - `partHeading` with `today` true gives `Rest of today`, `This morning`, `This afternoon`, `This evening`, `Tonight`; with false and `'Sat 26 Dec'` gives `Sat 26 Dec`, `Sat 26 Dec, morning`, `…, afternoon`, `…, evening`, `…, night`.
  - `buildWeatherHours` on a 48-hour block picks only the asked date's hours, rounds the temperature and the chance, turns `is_day` 1/0 into a boolean and leaves `rain` out for `null`. It is undefined for no block, lists of different lengths, a temperature that is `null`, and a date the block lacks.
- [ ] **Step 2: failing validation cases** in `test/weather-display.test.ts`. Valid: hours for today; for a later day in `days`; one hour; 24 hours; an hour without `rain`. Invalid: an unknown key in `hours` or in an hour; an unknown `part`; an empty list; 25 hours; hour 24, -1 or 1.5; hours out of order or repeated; a `date` not among `days`; `day` as a number; `rain` 101. The existing table runs each against the reader and the hub frame. Also: `buildWeatherDisplay` carries `hours` when given and has no `hours` key when not.
- [ ] **Step 3: failing tool tests.** `parseArgs(weatherTool, …)`: `part: null` and `part: ''` are dropped as fillers; `part: 'noon'` is refused. In `test/weather-session.test.ts` or `test/weather-hours.test.ts`, with a stubbed fetch and clock:
  - no `part`: the URL has no `hourly` parameter and the result's `weather` has no `hours`
  - `{ part: 'morning' }` at 09:15 local: `hourly` is `temperature_2m,weather_code,precipitation_probability,is_day`; the hours are 9, 10, 11; the text has a line `09:00: light rain, 42°F, rain chance 60%` for each hour and none for 08:00
  - `{ days: 2, part: 'morning' }`: tomorrow's date, hours 6 to 11
  - a place at UTC+9 while this machine's date is still the day before: the place's own hour and date decide
  - a reply without its hourly block: the card and text come as before, without `hours`
  - labels: `here · this morning`, `here · tonight`, `here · rest of today`; `days: 2` gives `here · tomorrow morning` and, for `rest`, `here · tomorrow`; `days: 4` gives `here · morning in 3 days` and, for `rest`, `here · in 3 days`
  - the hours survive the hub frame, a save and a reopen, and never reach the model as data
- [ ] **Step 4: run them** with `npx vitest run test/weather-hours.test.ts test/weather-display.test.ts test/weather-session.test.ts test/null-args.test.ts`. Expect failures.
- [ ] **Step 5: implement.** `part` is `z.enum(WEATHER_PARTS).optional()`, described as: `Only for a question about part of a day, to show it hour by hour: rest (the rest of the day), morning, afternoon, evening, night (tonight). It is the part of the last of the days`. The hour lines follow the day lines under `<that day's name>, hour by hour:`. "Now" comes from the fetch time and `utc_offset_seconds`; `nowHour` is passed only when the asked date is the place's date now.
- [ ] **Step 6: run `npm run check`**, green. Commit `feat(tools): weather knows the hours of a part of a day`.

### Task 2: the page draws the tiles

**Files:**
- Modify: `web/src/weather.ts`, `web/src/views/WeatherView.tsx`, `web/src/app.css` (beside `.weather-days`)
- Test: `test/web-weather.test.ts`

**Consumes:** `WeatherDisplay.hours`, `partHeading`. **Produces:** `WeatherCardView.hours?: { heading: string; tiles: { hour: number; time: string; kind: WeatherKind; temp: string; rain?: string }[] }`.

- [ ] **Step 1: failing tests.** With hours for today: `range` is undefined, `days` is empty, `facts` are the one-day facts, the heading is `This morning`, and a tile is `{ hour: 9, time: '9 AM' (en-US), kind: 'rain', temp: '42°', rain: '60%' }`. A clear hour with `day: false` is `night`. 19% has no `rain`. For a later day the heading is `Mon 21 Dec, morning` (en-GB) and the facts are only feels like and wind. Over an hour old, today's heading names the date. The summary says the heading, then each hour's time, condition, temperature and chance (from 20%, "rain" or "snow"). The markup has one `<li class="weather-hour">` a tile inside `<ol class="weather-hours">`, and no `weather-range` or `weather-days`. A card without `hours` draws as before.
- [ ] **Step 2: run, implement, run.** Time is `Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' })`. The grid is `repeat(auto-fill, minmax(<token>, 1fr))`, so tiles wrap and never scroll; lengths and colours come from tokens. Each tile's icon reuses `weatherIcon` and `PixelArt` as `DayRow` does, on the card's one frame clock.
- [ ] **Step 3: run `npm run check`**, green. Commit `feat(web): the weather card shows a tile an hour for part of a day`.

### Task 3: the terminal draws the tiles

**Files:**
- Modify: `src/ui/weatherlines.ts`, `src/ui/components.tsx` (`WeatherCard`)
- Test: `test/weather-lines.test.ts`

**Consumes:** `WeatherDisplay.hours`, `partHeading`. **Produces:** `WeatherCardLines.hours: WeatherLine[]`, empty without hours: the heading, then the tile lines.

- [ ] **Step 1: failing tests.** A tile is 8 columns: `9 AM`, `Rain`, `42°`, `60%` on four lines, left aligned, `floor(width / 8)` tiles a row and at least one, with a blank line between rows. The chance line is left out of a row where no hour reaches 20%. Words: clear Sun, night Moon, partly Partly, cloudy Cloud, fog Fog, rain Rain, snow Snow, storm Storm. With hours, `days` is empty and the high and low line goes. For a later day the chance line goes too, leaving the weather now and the wind. Headings as in task 2 (`Tue 22 Dec, morning`). At width 40 with 16 hours no line is wider than 40. `plain` gives the heading and `9 AM: rain, 42°, 60% chance of rain` an hour. `ToolLine` renders the heading and tiles.
- [ ] **Step 2: run, implement, run.**
- [ ] **Step 3: run `npm run check`**, green. Commit `feat(ui): the terminal's weather card shows a tile an hour for part of a day`.

### Task 4: docs and a live look (lead)

- [ ] README: the `weather` row and the weather card paragraph. CHANGELOG: extend the Unreleased "A weather card" entry or add a line after it.
- [ ] Look at the page's card in light and dark, desktop and phone widths, and the terminal's card.
- [ ] Ask the local model "what's the weather for the rest of the day?", "this morning", "tomorrow morning" and "what's the weather?". The first three must pass the right `part` and `days`, and the last must pass no `part`.
- [ ] `npm run check` on `main`, commit.
