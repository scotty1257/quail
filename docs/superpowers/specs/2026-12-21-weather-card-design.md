# Weather card

Approved by the author on 2026-12-21. Mockups: `2026-12-20-weather-card-mockups/index.html` (design A, "The quail
goes out in it", with the horizontal high and low bars).

## Intent

When the author asks about the weather, the answer should show the forecast as a picture, not only as a sentence. The
`weather` tool already fetches it (Open-Meteo, 1 to 7 days). Today the result is text for the model and a one-line
summary on the tool row.

## What the author sees

**Web and desktop app.** A card under the tool row and above the answer, in the same place the map card goes:

- **The scene.** A pixel-art band the full width of the card, about 46 art pixels tall: 4 CSS px an art pixel on a
  desktop column, 3 on a phone (under ~600px). Home's quail (`web/src/pixel/quail.ts`) stands on the ground at the
  right. The sky is one flat colour for today's condition, so the text over it has a known contrast. The left side
  of the sky shows the temperature now in Literata (56px, 44px on a phone), the condition in words, and the place.
  The weather moves in whole art pixels:
  - clear: a sun whose rays pulse
  - partly cloudy and overcast: drifting clouds
  - fog: drifting bands
  - rain and showers: falling drops, splashes on the ground, and the quail under a plum umbrella that stops the drops
  - snow: drifting flakes, white ground, and a snow cap on the quail's plume
  - thunderstorm: rain, the umbrella and a lightning bolt now and then. No full-card flash, for photosensitivity.
  - night (Open-Meteo's `is_day` is 0) with clear or partly cloudy skies: a dark sky, twinkling stars and a moon

  Both themes have their own sky, ground and cloud colours. The night sky is dark in both.
- **One day.** Below the scene, one line of facts: feels like, chance of rain (or snow), wind, and sunset. Under it a
  horizontal range bar: "Low 42°" on the left, then the bar, then "High 49°", with an accent dot at the temperature
  now.
- **Two to seven days.** In place of the facts and range, one row a day:
  - the day's name ("Today, Mon 21 Dec", then "Tue 22 Dec" and so on, from the forecast's own dates)
  - a 14×14 pixel icon for the day's condition, which moves
  - the chance of rain or snow, in the rain colour, shown only when it is 20% or more
  - the low, a range bar and the high

  Every row's bar sits on one shared scale running from the coldest low to the warmest high, so warm days sit right
  and cold days left. Today's row has the dot for now.
- **Motion.** A card moves only while it is on screen. Under Reduce Motion it holds its first frame. It uses the
  page's one frame clock (`web/src/pixel/frame.ts`).
- **Reopened conversations.** A reopened conversation draws the card from the saved forecast. When the forecast was
  fetched over an hour ago, the card says when, for example "Forecast from Sun 20 Dec, 9:14 AM".

**Terminal.** Lines that never change, because printed lines can't be redrawn (`<Static>`). They show the same 14×14
icon as 7 rows of half-block characters, the now line and the facts. Two or more days add one row a day, with a
bar built from `─` and `━`. The colours come from Covey.

## How many days

The model picks `days`. The tool's description gives it the mapping:

| The question | `days` |
|---|---|
| The weather, or today | 1 (the new default; it was 3) |
| Tomorrow | 2 |
| The next couple of days | 3 |
| The next few days | 4 |
| Next week, or the coming week | 7 |

The week rolls: it starts today, not on Monday. Today is always the first day.

## Data

`WeatherDisplay`, the display-only field on a tool result, as `map` is. The model never sees it, so the request and
the cached prefix stay the same bytes.

```ts
interface WeatherDisplay {
  kind: 'weather';
  place: string;                 // plain one-line label, at most 80 (isPlainLine)
  imperial: boolean;             // °F and mph, else °C and km/h
  at: number;                    // when it was fetched, ms since 1970
  now?: { temp: number; feels: number; code: number; wind: number; day: boolean };
  days: { date: string; code: number; hi: number; lo: number; rain: number; sunset: string }[]; // 1–7
}
```

- `date` is `YYYY-MM-DD` and `sunset` is `HH:MM`, both in the place's own time.
- `code` is a WMO code, a whole number from 0 to 99.
- `rain` is a percentage from 0 to 100.
- The temperatures are finite and no more than 200 in size. `wind` runs from 0 to 500.

`readWeatherDisplay` in `src/interaction/weather.ts` reads it strictly and fails closed, like `readMapDisplay`. The
zod schema in `src/engine/protocol/events.ts` applies the same rules, and one test holds the two to the same cases.
`weatherKind(code, day)` maps a code to one of `clear | night | partly | cloudy | fog | rain | snow | storm`. The
terminal, the page and the scene all use it.

The engine path follows `map` all the way through:

- `ToolResult.weather`
- the toolrunner copies it onto the stored message, and a failed call drops it
- `StoredMessage.weather` and a `shownWeather` reader
- `replayedResults`
- the frame schema, with protocol minor 1.16 (optional field)
- `endTool` and the tool `Block`

The `weather` tool asks Open-Meteo for `is_day` as well. The text the model reads gains one closing line: "The user
sees these numbers on a weather card: answer in a sentence or two about what they mean for the user's plans, without
repeating them."

## Shared art

`src/art/weather.ts` holds the 14×14 icon grids for each kind, with their frames and palettes for light and dark. The
page draws them as pixel art and the terminal as half blocks, so both show the same icon.

## Not doing

- An hourly forecast, or a calendar week that runs Monday to Sunday.
- A weather card in the SwiftUI app (`macos/`, being retired).
- Changing `quail today`'s weather (wttr.in).
