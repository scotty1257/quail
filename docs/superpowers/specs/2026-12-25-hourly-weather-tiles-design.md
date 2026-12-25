# Hourly weather tiles

Approved by the author on 2026-12-25. Adds to the weather card (`2026-12-21-weather-card-design.md`), whose "Not
doing" list had left an hourly forecast out.

## Intent

When the author asks about part of a day ("the rest of the day", "this morning", "Saturday afternoon"), the weather
card shows a tile for each hour of it instead of the day's low and high. It is for deciding when to go out and what to
wear.

## What the author sees

```
This morning
 9 AM   10 AM   11 AM
 [rain] [rain]  [cloud]
  42°    43°     45°
  60%    40%
```

- **Periods.** Morning is 6 AM to noon, afternoon noon to 6 PM, evening and tonight 6 PM to midnight. The rest of the
  day runs from the current hour to midnight. All in the place's own time.
- **Past hours** of today drop off, unless the whole period is over: "this morning" asked at 3 PM shows all of it.
- **Later days** work the same way ("tomorrow morning", "Saturday afternoon"). The rest of a day that has not begun is
  the whole day.
- **Heading.** "This morning", "This afternoon", "This evening", "Tonight" or "Rest of today" on a fresh forecast for
  today. Any other day, and a forecast over an hour old, names the date: "Sat 26 Dec, morning", or
  the date alone for the rest of that day.
- **Page.** The quail scene stays, showing the weather now. Under it are the facts, the heading and the tiles, which
  replace the low to high bar. A tile has the hour, the 14×14 moving icon (a moon on a clear night), the temperature,
  and the chance of rain or snow from 20%. Tiles wrap onto more rows and never scroll sideways.
- **Terminal.** The same tiles in columns, with a short word (Sun, Moon, Partly, Cloud, Fog, Rain, Snow, Storm)
  in place of the icon. A screen reader gets a sentence an hour.
- **Facts for a later day** are only those about now (feels like, wind): today's rain and sunset would read as that
  day's.
- **The answer.** The model reads the hours as text, so it can say "the rain stops by 11".
- "What's the weather?" and questions about several days look as they did.

## Approaches

1. **The model names the period** (picked): one optional `part` on the `weather` tool. The model already turns "next
   few days" into a number, and this handles any wording.
2. **The card matches the author's words.** It breaks on any phrase not listed, and the tool must fetch the hours
   before a card exists.
3. **Always show the hours of a one-day forecast.** No choice for the model to get wrong, but it changes "What's the
   weather?", which was to stay as it is.

## Data

- `weather` gains `part`: `rest`, `morning`, `afternoon`, `evening` or `night`. It applies to the last of the `days`
  asked for: 1 today, 2 tomorrow. One flat optional enum, to keep the schema easy for a local model.
- With `part`, the request also asks Open-Meteo for hourly temperature, weather code, chance of rain and `is_day`.
  Without it the request is as before.
- `WeatherDisplay` gains an optional `hours: { date, part, list }`, where `date` is one of the card's days and `list`
  holds 1 to 24 of `{ hour, temp, code, rain?, day }`. It is read strictly and fails closed like the rest, by the
  reader and by the hub frame. Protocol minor 1.26.
- A reply whose hourly block is missing or broken gives the card without `hours`, never repaired ones.

## Not doing

- Hours for a question that names no part of a day.
- Changing `quail today` (wttr.in).
