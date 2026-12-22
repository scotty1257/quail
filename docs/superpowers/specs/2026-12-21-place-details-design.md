# Place details under the map

Approved by the author on 2026-12-21, for quail web **and** the desktop app.

## Intent

When a search finds places, the author should be able to pick one and call or visit it from the page. The `places` tool
already has each place's kind, address, hours, phone and website, but the map gets only names and coordinates.

## Approaches

- **Extend the numbered list under the map (picked).** Its rows are already tied to the pins and show the distance.
- A separate card: it would repeat every name, and need its own tie to the pins.
- Pop-ups on the pins: they hide the details and make places hard to compare.

## What the author sees

```
① Heart Coffee                      240 m NE
   Cafe · 2211 E Burnside St
   Today 7 AM – 6 PM ▾
   (503) 555-0142 · heartroasters.com
```

- **Hours.** Today's, and the whole week on a click. Hours that are the same every day are one line. Hours outside the
  simple shapes (seasons, sunrise, comments) show exactly as OpenStreetMap writes them. No "Open now": the data misses
  holidays and goes stale. "Today" is the reader's day, so a search around a named place, which may be in another time
  zone, says the weekday's name instead.
- **Phone and website.** A number that can be dialled is a `tel:` link; anything else is text. A website is a link
  only when it is a plain http(s) address, shown as its host.
- **Pins.** Clicking a pin also scrolls its row into view, and opens a folded list when the row is in the fold.
- **Missing details** leave their line out. Long lists still fold after six rows.
- **Unchanged:** routes, "where am I", saved conversations (no details, same map) and the terminal's Maps link.
- A route's map does not replace a search's map in a folded turn when that would lose the details.

## Desktop app

It draws the same page, so the list comes with it. Its windows open only http, https and mailto links, so `linkAction`
also lets out `tel:`, and only an optional `+` followed by 3 to 15 digits: no extension, pause or service code.

## Data

`MapPoint.details?: { kind?, address?, hours?, phone?, website? }`, on numbered points only. At least one is present,
and each is a non-empty plain line: `kind` 80, `address` 120, `hours` 255 (OpenStreetMap's own limit), `phone` 40, and
`website` passes `isSourceUrl`. `readMapDisplay` and the frame's zod schema apply the same rules. Protocol minor +1.

The model never sees this field. The tool's text gains one closing line telling it to recommend a place or two, not
recite the list. It does not say what the user can see, because the terminal has no list.
